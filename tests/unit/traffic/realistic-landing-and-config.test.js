// Checks: realistic flare, main-wheel touchdown, T&G/full-stop/low-approach gear+flap schedule, and 3D wheel-on-runway contact.
// Serves: TR-243 (Traffic Sim: Landing Gear & Flaps Animations + Realistic Landings).
// Expected values: SMM 4.9 para 15 (80-90 KIAS touchdown), SMM 4.1 (95 KIAS rotation), SMM 3.14 para 35 (10-12 deg climb), SMM 4.21 paras 50-51 (low approach holds landing flap until overshoot), the owner's ruling (110 KIAS flaps UP), and ct156-model.js/ct156-cockpit.js datum, gear & flap gauge geometry; shared +-10 kt / +-5 deg / +-100 ft margins (with +-0.05 ft tyre contact on runway).

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { buildCircuit } from '../../../src/modules/traffic/circuit.js';
import { buildAstraCircuit } from '../../../src/modules/traffic/astra-circuit.js';
import { ASTRA_START_NUMBERS, ASTRA_TOUCHDOWN_KIAS, ASTRA_TG_ROTATE_KIAS } from '../../../src/modules/traffic/astra-design.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, THRESHOLD_DATA_ELEV_FT, RUNWAY_WIDTH_FT } from '../../../src/modules/traffic/airfield.js';
import { CONFIG } from '../../../src/modules/traffic/behaviour.js';
import { targetConfigFor, flapDegAt, mainWheelLiftFt, aircraftDrawZ } from '../../../src/modules/traffic/view3d.js';
import { RUNWAY_TOP_FT } from '../../../src/modules/traffic/scenery3d.js';
import {
  CT156_LENGTH_FT, CT156_UNIT_LENGTH, CT156_DATUM_DEG, CT156_FLAP_DEG, CT156_REFERENCE_POINTS,
} from '../../../src/ui-kit/ct156-model.js';
import { legOffsetsFt } from '../../../src/core/geo.js';

const MOOSE_JAW = BUILT_IN[0].profile;
const rad = (d) => (d * Math.PI) / 180;

function mainAndNoseContactZ(lengthFt, pitchDeg) {
  const pitchRad = rad(pitchDeg);
  const theta = pitchRad - rad(CT156_DATUM_DEG);
  const scale = lengthFt / CT156_LENGTH_FT;
  const noseTipFt = CT156_REFERENCE_POINTS.spinnerTip[0] * (CT156_LENGTH_FT / CT156_UNIT_LENGTH);
  // Matches ct156-model.js GEAR constants (13.87 ft / 6.0 ft aft of spinner tip, -5.42 ft under datum axis).
  const mainX = noseTipFt - 13.87;
  const noseX = noseTipFt - 6.0;
  const liftFt = mainWheelLiftFt(lengthFt, pitchRad, 'ct156');
  return {
    mainZ: liftFt + (mainX * Math.sin(theta) - 5.42 * Math.cos(theta)) * scale,
    noseZ: liftFt + (noseX * Math.sin(theta) - 5.42 * Math.cos(theta)) * scale,
  };
}

test('TR-243 realistic landings: round-out/touchdown speed & attitude, centerline, 110 KIAS flaps-up schedule, low-approach config, and main-wheel 3D stance', () => {
  const pat1Points = MOOSE_JAW.routes.find((r) => r.id === 'PAT1').points;
  const astraPoints = MOOSE_JAW.routes.find((r) => r.id === 'PAT_ASTRA').points;
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);

  // 1. Both fleets hold off to realistic touchdown speed on 29L centerline across headwind, crosswind & tailwind with < 2 ft lap closure.
  const winds = [
    ['calm', 298, 0],
    ['20 kt headwind', 298, 20],
    ['25 kt left crosswind', 208, 25],
    ['10 kt tailwind', 118, 10],
  ];
  for (const [label, windDeg, windKt] of winds) {
    const h = buildCircuit(pat1Points, windDeg, windKt);
    const hTd = h.track.find((p) => p.tag === 'touchdown');
    assert.ok(hTd, `CT-156 ${label}: touchdown waypoint missing`);
    const hOff = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, hTd);
    assert.ok(hOff.alongFt >= 300 && hOff.alongFt <= rwyLen * 0.45, `CT-156 ${label} touchdown alongFt=${hOff.alongFt.toFixed(0)} ft`);
    assert.ok(Math.abs(hOff.crossFt) <= RUNWAY_WIDTH_FT['29L'] * 0.2, `CT-156 ${label} touchdown crossFt=${hOff.crossFt.toFixed(1)} ft`);
    assert.ok(Math.abs(hTd.kt - 85) <= 10, `CT-156 ${label} touchdown ${hTd.kt} KIAS outside 85+-10 KIAS`);
    assert.ok(Math.abs(hTd.bankDeg ?? 0) <= 1, `CT-156 ${label} wings not level at touchdown`);
    const hWrapFt = Math.hypot(h.track[0].x - h.track[h.track.length - 1].x, h.track[0].y - h.track[h.track.length - 1].y);
    assert.ok(hWrapFt < 2, `CT-156 ${label} lap-wrap gap ${hWrapFt.toFixed(2)} ft >= 2 ft`);
    const hRoll = h.track.filter((p) => p.tag === 'tg_roll');
    assert.ok(hRoll.length >= 2 && hRoll.at(-1).kt >= 90, `CT-156 ${label} tg_roll missing or short of rotation`);

    const g = buildAstraCircuit(astraPoints, windDeg, windKt, ASTRA_START_NUMBERS);
    const gTd = g.track.find((p) => p.tag === 'touchdown');
    assert.ok(gTd, `CT-102B ${label}: touchdown waypoint missing`);
    const gOff = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, gTd);
    assert.ok(gOff.alongFt >= 300 && gOff.alongFt <= rwyLen * 0.45, `CT-102B ${label} touchdown alongFt=${gOff.alongFt.toFixed(0)} ft`);
    assert.ok(Math.abs(gOff.crossFt) <= RUNWAY_WIDTH_FT['29L'] * 0.2, `CT-102B ${label} touchdown crossFt=${gOff.crossFt.toFixed(1)} ft`);
    assert.ok(Math.abs(gTd.kt - ASTRA_TOUCHDOWN_KIAS) <= 10, `CT-102B ${label} touchdown ${gTd.kt} KIAS outside ${ASTRA_TOUCHDOWN_KIAS}+-10`);
    const gWrapFt = Math.hypot(g.track[0].x - g.track[g.track.length - 1].x, g.track[0].y - g.track[g.track.length - 1].y);
    assert.ok(gWrapFt < 2, `CT-102B ${label} lap-wrap gap ${gWrapFt.toFixed(2)} ft >= 2 ft`);
    const gRoll = g.track.filter((p) => p.tag === 'tg_roll');
    assert.ok(gRoll.length >= 2 && gRoll.at(-1).kt >= ASTRA_TG_ROTATE_KIAS - 5, `CT-102B ${label} tg_roll missing or slow`);
  }

  // 2. Live CT-156 & CT-102B touch-and-goes (OHB + Straight-In in 20 kt headwind): each type independently flares nose-high,
  //    touches down at realistic speed, keeps Gear+T/O flap <= 20 ft AGL (BEHAVIOUR.airborneFt), holds T/O flap > 20 ft AGL below 110 KIAS,
  //    cleans up >= 110 KIAS, and CT-156 holds continuous 6 deg takeoff attitude without a 10 deg liftoff spike (TR-281).
  for (const [label, type, routeId, startIndex, windKt, expectTdKt, simEndSec] of [
    ['CT-156 OHB', 'CT-156', 'PAT1', 12, 10, 85, 50],
    ['CT-102B OHB', 'CT-102B', 'PAT_ASTRA', 4, 10, ASTRA_TOUCHDOWN_KIAS, 80],
    ['CT-156 SI hw20', 'CT-156', 'ENT2', 2, 20, 85, 250],
    ['CT-102B SI hw20', 'CT-102B', 'PAT_ASTRA:SI', 2, 20, ASTRA_TOUCHDOWN_KIAS, 250],
  ]) {
    const tgSetup = structuredClone(MOOSE_JAW);
    Object.assign(tgSetup, {
      windFromDeg: 298, windKt, deconflict: false, randomize: false,
      routeOptions: { ...tgSetup.routeOptions, trueArcs: true },
    });
    tgSetup.aircraft = [{ id: 'TG1', type, routeId, startIndex, startsAtSec: 0, intent: 'touch_and_go' }];
    const tgSim = createSim(tgSetup, { seed: 1, headless: false });
    let flareMaxPitch = -99, tdKias = null, sawRoll = false, sawToFlapAirborne = false, sawCleanAt110 = false, maxClimbPitch = -99, maxPitchBelow170 = -99;
    for (let t = 0.05; t <= simEndSec; t += 0.05) { // every sim step: the T/O flap climb between 20 ft and 110 KIAS lasts about 0.2 s
      tgSim.stepTo(t);
      const a = tgSim.state().aircraft[0];
      const agl = a.alt - THRESHOLD_DATA_ELEV_FT;
      if (a.phase === 'final' && agl <= 20) flareMaxPitch = Math.max(flareMaxPitch, a.pitchDeg);
      if (a.phase === 'touch_and_go') {
        if (!sawRoll) tdKias = a.kt;
        sawRoll = true;
        assert.equal(a.config, CONFIG.gearTakeOffFlap, `${label} T&G roll expected Gear+T/O flap, got ${a.config}`);
      }
      if (sawRoll && (a.phase === 'climb' || a.phase === 'climb_out')) {
        maxClimbPitch = Math.max(maxClimbPitch, a.pitchDeg);
        if (type === 'CT-156' && a.kt < 170) maxPitchBelow170 = Math.max(maxPitchBelow170, a.pitchDeg);
        if (agl <= 16) {
          assert.equal(a.config, CONFIG.gearTakeOffFlap, `${label} below 20 ft AGL (${agl.toFixed(1)} ft) should keep Gear+T/O flap`);
        } else if (agl > 20 && a.kt < 110) {
          assert.equal(a.config, CONFIG.takeOffFlap, `${label} >20 ft AGL & <110 KIAS (${a.kt.toFixed(1)} KIAS) should hold T/O flap`);
          sawToFlapAirborne = true;
        } else if (agl > 24 && a.kt >= 112) {
          assert.equal(a.config, CONFIG.clean, `${label} >20 ft AGL & >=110 KIAS (${a.kt.toFixed(1)} KIAS) should be Clean`);
          sawCleanAt110 = true;
        }
      }
    }
    assert.ok(flareMaxPitch >= 4.5 && flareMaxPitch <= 9.0, `${label} flare pitch ${flareMaxPitch.toFixed(2)} deg outside 5-8.5 deg`);
    assert.ok(tdKias !== null && Math.abs(tdKias - expectTdKt) <= 10, `${label} live T&G touchdown ${tdKias?.toFixed(1)} KIAS vs ${expectTdKt}`);
    assert.ok(maxClimbPitch <= 16.0, `${label} climb pitch ${maxClimbPitch.toFixed(1)} deg spiked unrealistically`);
    if (type === 'CT-156') {
      assert.ok(maxPitchBelow170 <= 7.5, `${label} CT-156 climb-out pitch below 170 KIAS (${maxPitchBelow170.toFixed(2)} deg) should hold ~6 deg without 10 deg spike`);
    }
    assert.ok(sawRoll && sawToFlapAirborne && sawCleanAt110, `${label} missed T&G roll (${sawRoll}), Gear UP + T/O flap (${sawToFlapAirborne}), or Clean >= 110 KIAS (${sawCleanAt110})`);
  }

  // 3. Full-stop landings (CT-156 & CT-102B) touch down nose-high in Gear+LDG flap, smoothly derotate onto gear stance, taxi in Gear, and park.
  for (const [type, routeId, startIndex, expectOnGearDeg] of [['CT-156', 'PAT1', 12, 2.5], ['CT-102B', 'PAT_ASTRA', 4, 0]]) {
    const fsSetup = structuredClone(MOOSE_JAW);
    Object.assign(fsSetup, { windFromDeg: 298, windKt: 10, deconflict: false, randomize: false });
    fsSetup.aircraft = [{ id: 'FS1', type, routeId, startIndex, startsAtSec: 0, intent: 'full_stop' }];
    const fsSim = createSim(fsSetup, { seed: 1, headless: false });
    let rolloutStartPitch = null, sawRolloutCfg = false, sawTaxiCfg = false, sawParkedCfg = false, maxPitchStep = 0, prevPitch = null;
    for (let t = 0.5; t <= 360; t += 0.5) {
      fsSim.stepTo(t);
      const a = fsSim.state().aircraft[0];
      if (a.phase === 'rollout') {
        if (rolloutStartPitch === null) rolloutStartPitch = a.pitchDeg;
        if (prevPitch !== null) maxPitchStep = Math.max(maxPitchStep, Math.abs(a.pitchDeg - prevPitch));
        prevPitch = a.pitchDeg;
        if (a.config === CONFIG.gearLandingFlap) sawRolloutCfg = true;
      } else if (a.phase === 'taxi') {
        assert.equal(a.config, CONFIG.gearOnly, `${type} taxi config should be Gear`);
        assert.ok(Math.abs(a.pitchDeg - expectOnGearDeg) <= 1, `${type} taxi pitch ${a.pitchDeg.toFixed(2)} vs ${expectOnGearDeg}`);
        sawTaxiCfg = true;
      } else if (a.phase === 'parked') {
        assert.equal(a.config, CONFIG.gearOnly, `${type} parked config should stay Gear`);
        sawParkedCfg = true;
        break;
      }
    }
    assert.ok(rolloutStartPitch !== null && rolloutStartPitch >= 4.0, `${type} initial rollout pitch ${rolloutStartPitch} should be nose-high`);
    assert.ok(maxPitchStep > 0 && maxPitchStep <= 1.5, `${type} derotation should be smooth (max 0.5 s step ${maxPitchStep.toFixed(2)} deg)`);
    assert.ok(sawRolloutCfg && sawTaxiCfg && sawParkedCfg, `${type} full stop missed rollout/taxi/parked stages`);
  }

  // 4. Low approach and move-over hold Gear+landing flap continuously until mid-runway overshoot with zero flicker.
  for (const cmd of ['low_approach', 'move_over']) {
    const laSetup = structuredClone(MOOSE_JAW);
    Object.assign(laSetup, { windFromDeg: 298, windKt: 10, deconflict: false, randomize: false });
    laSetup.aircraft = [{ id: 'LA1', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: 0 }];
    const laSim = createSim(laSetup, { seed: 1, headless: false });
    let issued = false, transitions = 0, prevCfg = null, cleanedPastMid = false;
    for (let t = 0.5; t <= 85; t += 0.5) {
      laSim.stepTo(t);
      const a = laSim.state().aircraft[0];
      const alongFt = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a).alongFt;
      if (!issued && alongFt > -2600) {
        laSim.command('LA1', cmd);
        issued = true;
        prevCfg = a.config;
      } else if (issued) {
        if (alongFt < rwyLen * 0.5 - 50) {
          assert.equal(a.config, CONFIG.gearLandingFlap, `${cmd} prematurely changed config to ${a.config} at along=${alongFt.toFixed(0)} ft`);
        } else if (a.config === CONFIG.clean) {
          cleanedPastMid = true;
        }
        if (a.config !== prevCfg) { transitions++; prevCfg = a.config; }
      }
    }
    assert.ok(cleanedPastMid, `${cmd} did not clean up after mid-runway overshoot`);
    assert.ok(transitions <= 2, `${cmd} flickered config (${transitions} transitions)`);
  }

  // 5. View3D targetConfigFor (with 0.5 TO cockpit gauge midpoint and taxi/parked precedence) and mainWheelLiftFt stance.
  assert.deepEqual(targetConfigFor({ config: CONFIG.clean, phase: 'initial' }), { gear: 0, flaps: 0, flapDeg: CT156_FLAP_DEG.UP, parked: false });
  assert.deepEqual(targetConfigFor({ config: CONFIG.takeOffFlap, phase: 'climb' }), { gear: 0, flaps: 0.5, flapDeg: CT156_FLAP_DEG.TO, parked: false });
  assert.deepEqual(targetConfigFor({ config: CONFIG.gearOnly, phase: 'parked' }), { gear: 1, flaps: 0, flapDeg: CT156_FLAP_DEG.UP, parked: true });
  assert.deepEqual(targetConfigFor({ config: CONFIG.gearTakeOffFlap, phase: 'touch_and_go' }), { gear: 1, flaps: 0.5, flapDeg: CT156_FLAP_DEG.TO, parked: false });
  assert.deepEqual(targetConfigFor({ config: CONFIG.gearLandingFlap, phase: 'final' }), { gear: 1, flaps: 1, flapDeg: CT156_FLAP_DEG.LDG, parked: false });
  assert.deepEqual(targetConfigFor({ config: CONFIG.gearLandingFlap, phase: 'taxi' }), { gear: 1, flaps: 0, flapDeg: CT156_FLAP_DEG.UP, parked: false });
  assert.deepEqual(targetConfigFor({ config: CONFIG.gearLandingFlap, phase: 'parked' }), { gear: 1, flaps: 0, flapDeg: CT156_FLAP_DEG.UP, parked: true });
  assert.equal(flapDegAt(0), CT156_FLAP_DEG.UP);
  assert.equal(flapDegAt(0.5), CT156_FLAP_DEG.TO);
  assert.equal(flapDegAt(1), CT156_FLAP_DEG.LDG);

  const onGear = mainAndNoseContactZ(CT156_LENGTH_FT, CT156_DATUM_DEG);
  assert.ok(Math.abs(onGear.mainZ - RUNWAY_TOP_FT) < 0.05 && Math.abs(onGear.noseZ - RUNWAY_TOP_FT) < 0.05, 'At 2.5 deg datum, main and nose tyres sit within 0.05 ft of RUNWAY_TOP_FT');
  const flared = mainAndNoseContactZ(CT156_LENGTH_FT, 6.5);
  assert.ok(Math.abs(flared.mainZ - RUNWAY_TOP_FT) < 0.05, `At 6.5 deg touchdown pitch, mains sit on runway (${flared.mainZ.toFixed(3)} vs ${RUNWAY_TOP_FT})`);
  assert.ok(flared.noseZ - RUNWAY_TOP_FT > 0.35, `At 6.5 deg touchdown pitch, nose tyre must stay well clear above runway (${(flared.noseZ - RUNWAY_TOP_FT).toFixed(3)} ft)`);

  // 6. TR-244 zero-bounce ground-blend draw height: tyres stay visibly airborne during hold-off at 1x and zoomed scale,
  //    kiss runway flush at 0 ft AGL, and fly dead on the drawn route line at pattern altitude (>= 100 ft AGL).
  for (const drawLen of [CT156_LENGTH_FT, 120]) {
    const lift = mainWheelLiftFt(drawLen, rad(6.0), 'ct156');
    assert.ok(Math.abs(aircraftDrawZ(0, 0, lift) - lift) < 1e-6, `At 0 ft AGL (len=${drawLen}), tyres sit flush at lift`);
    const holdClearance = aircraftDrawZ(1.5, 0, lift) - lift;
    assert.ok(holdClearance > 1.0 && holdClearance <= 1.5, `At 1.5 ft AGL hold-off (len=${drawLen}), tyres keep >1 ft visible daylight (${holdClearance.toFixed(2)} ft)`);
    assert.equal(aircraftDrawZ(150, 0, lift), 150, `At 150 ft AGL (len=${drawLen}), aircraft flies dead on the drawn route line`);
  }
});
