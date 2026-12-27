// Checks: a Phase 2 Solo pilot wanders past 80 ft off pattern altitude (3,500 ft) on level legs and recovers smoothly inside 50 ft within 60 s (< 15 ft/s rate), rewinds 300 s -> 120 s -> 300 s bit-exact, and leaves Ideal [OFF] with zero attached pilot state.
// Serves: Traffic Pattern Sim Slice 2 (FPO-S2 / TR-253: SSOT pilot-profiles.js, pilot-brain.js altitude spring-damper, GROUPS rewind, and zero-OFF-overhead).
// Expected values: 3,500 ft pattern height (SMM Fig 4.9 / TR-R4), 260 ft soft cap and 15 ft/s (~900 fpm) rate smoothness (Sec 2 est. / TR-225), and bit-exact rewind determinism (TR-R21).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { magneticToTrue, PATTERN_ALT_FT } from '../../../src/modules/traffic/airfield.js';
import { LEVEL_WANDER_PHASES } from '../../../src/modules/traffic/manoeuvres.js';
import { DEFAULTS } from '../../../src/modules/traffic/defaults.js';
import { PILOT_PROFILES } from '../../../src/modules/traffic/pilot-profiles.js';

function makePat1Setup(extra = {}) {
  const base = BUILT_IN[0].profile;
  return {
    name: 'Pilot OODA S2 Altitude Test',
    anchor: structuredClone(base.anchor),
    routes: structuredClone(base.routes),
    aircraft: [
      { id: 'A1', type: 'CT-156', routeId: 'PAT1', startIndex: 3, startsAtSec: 0, intent: 'touch_and_go' },
    ],
    routeOptions: { flyRoundedTurns: true, radiusFromG: true, manualRadiusFt: 1800, trueArcs: true, straightInTurnsForWind: true },
    windFromDeg: magneticToTrue(289),
    windKt: 10,
    deconflict: false,
    randomize: false,
    ...extra,
  };
}

test('Phase 2 Solo altitude wander strays past 80 ft and recovers smoothly on level legs, rewinds bit-exact, and Ideal [OFF] attaches zero pilot state', () => {
  // 1. Real PAT1 flight with Phase 2 Solo flying deviations active for 10 min (600 s).
  const sim = createSim(makePat1Setup({
    pilotProfile: 'phase2_solo',
    flyingDeviations: true,
    oodaPerception: false,
    pilotSeed: 2026,
  }), { seed: 2026 });

  const capFt = PILOT_PROFILES.phase2_solo.alt.capFt;
  let maxLevelErrFt = 0;
  let maxLevelClimbFtps = 0;
  let excursionsOver80 = 0;
  let maxRecoverySec = 0;
  let excStartSec = null;
  let at300 = null;

  for (let sec = 0.5; sec <= 600; sec += 0.5) {
    sim.stepTo(sec);
    const st = sim.state().aircraft[0];
    const snapAc = sim.snapshot().aircraft[0];
    assert.ok(snapAc.pilot && typeof snapAc.pilot.skillId === 'string', 'pilot state attached when phase2_solo is active');
    for (const [k, v] of Object.entries(snapAc.pilot)) {
      if (k !== 'skillId') assert.ok(Number.isFinite(v), `pilot.${k} must remain finite (got ${v})`);
    }

    const bias = Number.isFinite(snapAc.altBiasCurrentFt) ? snapAc.altBiasCurrentFt : 0;
    const nominalAlt = st.alt - bias;
    const onLevelLeg = LEVEL_WANDER_PHASES.has(st.phase) && Math.abs(nominalAlt - PATTERN_ALT_FT) < 5;
    if (onLevelLeg) {
      const errFt = Math.abs(st.alt - PATTERN_ALT_FT);
      if (errFt > maxLevelErrFt) maxLevelErrFt = errFt;
      if (Math.abs(st.climbFtps) > maxLevelClimbFtps) maxLevelClimbFtps = Math.abs(st.climbFtps);
      assert.ok(errFt <= capFt + 1e-6, `level deviation ${errFt.toFixed(1)} ft must stay within soft cap ${capFt} ft`);
      assert.ok(Math.abs(st.climbFtps) < 15, `level vertical rate ${st.climbFtps.toFixed(2)} ft/s must stay smooth (< 15 ft/s)`);

      if (excStartSec === null && errFt > 80) {
        excStartSec = sec;
        excursionsOver80++;
      } else if (excStartSec !== null) {
        const elapsed = sec - excStartSec;
        if (errFt <= 50) {
          if (elapsed > maxRecoverySec) maxRecoverySec = elapsed;
          excStartSec = null;
        } else {
          assert.ok(elapsed <= 60, `excursion > 80 ft started at ${excStartSec}s did not recover inside 50 ft within 60 s (still ${errFt.toFixed(1)} ft at ${sec}s)`);
        }
      }
    } else {
      excStartSec = null;
    }

    if (sec === 300) {
      at300 = {
        x: st.x,
        y: st.y,
        alt: st.alt,
        altBiasCurrentFt: snapAc.altBiasCurrentFt ?? 0,
        pilot: { ...snapAc.pilot },
      };
    }
  }

  assert.ok(excursionsOver80 >= 1 && maxLevelErrFt > 80,
    `Phase 2 Solo must wander past 80 ft off 3,500 ft at least once in 10 min (maxErr=${maxLevelErrFt.toFixed(1)} ft, count=${excursionsOver80})`);
  assert.ok(maxRecoverySec <= 60, `all recovered excursions finished within 60 s (max=${maxRecoverySec.toFixed(1)} s)`);
  assert.ok(maxLevelClimbFtps > 0.5 && maxLevelClimbFtps < 15,
    `level vertical rate shows smooth non-zero oscillation (${maxLevelClimbFtps.toFixed(2)} ft/s)`);

  // 2. Rewind determinism: 300 s -> rewind to 120 s -> re-run to 300 s matches bit-exact.
  assert.ok(at300 !== null, 'captured 300 s reference state');
  sim.seek(120);
  assert.equal(sim.steps, 2400, 'seek(120) rewinds sim cleanly to step 2,400 (120 s)');
  sim.stepTo(300);
  assert.equal(sim.steps, 6000, 'stepTo(300) returns cleanly to step 6,000 (300 s)');
  const stRewound = sim.state().aircraft[0];
  const snapRewound = sim.snapshot().aircraft[0];
  assert.equal(stRewound.x, at300.x, 'rewound x at 300 s is bit-exact');
  assert.equal(stRewound.y, at300.y, 'rewound y at 300 s is bit-exact');
  assert.equal(stRewound.alt, at300.alt, 'rewound alt at 300 s is bit-exact');
  assert.equal(snapRewound.altBiasCurrentFt ?? 0, at300.altBiasCurrentFt, 'rewound altBiasCurrentFt at 300 s is bit-exact');
  assert.deepEqual(snapRewound.pilot, at300.pilot, 'rewound a.pilot state at 300 s is bit-exact');

  // 3. Ideal [OFF] isolation: defaults to 'ideal', attaches zero pilot keys and zero wander.
  assert.equal(DEFAULTS.pilotProfile, 'ideal');
  assert.equal(DEFAULTS.flyingDeviations, false);
  assert.equal(DEFAULTS.oodaPerception, false);
  const offSim = createSim(makePat1Setup({
    pilotProfile: DEFAULTS.pilotProfile,
    flyingDeviations: DEFAULTS.flyingDeviations,
    oodaPerception: DEFAULTS.oodaPerception,
  }), { seed: 2026 });
  offSim.stepTo(120);
  const offStateAc = offSim.state().aircraft[0];
  const offSnapAc = offSim.snapshot().aircraft[0];
  assert.equal(offSnapAc.pilot, undefined, 'Ideal [OFF] must not attach a.pilot');
  assert.equal(Object.hasOwn(offSnapAc, 'pilot'), false, 'Ideal [OFF] leaves zero pilot property on snapshot aircraft');
  assert.equal(offSnapAc.altBiasCurrentFt, undefined, 'Ideal [OFF] must not attach altBiasCurrentFt');
  assert.ok(Math.abs(offStateAc.alt - PATTERN_ALT_FT) < 1, `Ideal [OFF] holds level 3,500 ft exact (got ${offStateAc.alt.toFixed(2)} ft)`);
});
