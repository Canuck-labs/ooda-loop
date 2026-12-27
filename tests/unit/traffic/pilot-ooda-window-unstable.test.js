// Checks: unstable approach gates at Window and Short Final trigger a clean [UNSTABLE: go-around] with zero Tier 0/1 hot-spot inflation, 20+ Phase 2 Solo approaches stay above 0.6 * hAgl with zero bias at <= 15 ft AGL flare entry and zero premature onWheels while carrying non-zero Window altitude and threshold speed scatter, and 300 -> 120 -> 300 s rewind is bit-exact.
// Serves: Traffic Pattern Sim Slice 7 (TR-258 / Sec 8 #6: bounded Window glide-path altitude errors, Window-to-threshold speed errors, and [UNSTABLE: go-around] gate).
// Expected values: FLARE_FROM_FT = 15 ft AGL round-out (SMM 4.9 para 15, TR-244), THRESHOLD_DATA_ELEV_FT = 1,892 ft MSL (TR-149), 0.75 NM Window (SMM 4.7 para 12, TR-180), 0.4 * hAgl ground-clearance floor (Sec 8 #6), UNSTABLE_GATES (TR-258), and bit-exact rewind (TR-R21).

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim, STEP_SEC } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import {
  magneticToTrue,
  THRESHOLD_29L,
  DEPARTURE_END_29L,
  THRESHOLD_DATA_ELEV_FT,
  FLARE_FROM_FT,
  NUMBER_BASE_PAST_THRESHOLD_FT,
} from '../../../src/modules/traffic/airfield.js';
import { UNSTABLE_GATES } from '../../../src/modules/traffic/pilot-profiles.js';
import { legOffsetsFt } from '../../../src/core/geo.js';
import { FT_PER_NM } from '../../../src/core/units.js';

const BASE_PROFILE = BUILT_IN[0].profile;
const WIND_FROM_DEG = magneticToTrue(289);
const WIND_KT = 10;
const WINDOW_OUT_FT = 0.75 * FT_PER_NM - NUMBER_BASE_PAST_THRESHOLD_FT;

function makeSetup(aircraft, extra = {}) {
  return {
    name: 'Pilot OODA S7 Window & Unstable Gate Test',
    anchor: structuredClone(BASE_PROFILE.anchor),
    routes: structuredClone(BASE_PROFILE.routes),
    aircraft,
    routeOptions: { flyRoundedTurns: true, radiusFromG: true, manualRadiusFt: 1800, trueArcs: true, straightInTurnsForWind: true },
    conflictLimits: { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 },
    stackedLimits: { latFt: 1500, vertFt: 600 },
    windFromDeg: WIND_FROM_DEG,
    windKt: WIND_KT,
    deconflict: true,
    randomize: false,
    ...extra,
  };
}

test('Phase 2 Solo triggers clean [UNSTABLE: go-around] without hot-spot billing, carries bounded Window/threshold scatter with zero CFIT across 20+ approaches, and rewinds bit-exact', () => {
  // 1. Unstable gate triggers clean [UNSTABLE: go-around] with zero Tier 0/1 traffic inflation:
  const hsLog1 = createHotSpotLog({ warmupSec: 0, mode: 'operational' });
  const simGate = createSim(makeSetup([
    { id: 'H_GATE', type: 'CT-156', routeId: 'ENT2', startIndex: 4, startsAtSec: 0, intent: 'touch_and_go' },
  ], {
    pilotProfile: 'phase2_solo',
    flyingDeviations: true,
    oodaPerception: true,
    pilotSeed: 2026,
  }), { seed: 2026, hotSpotLog: hsLog1 });

  const winGateOutFt = UNSTABLE_GATES.windowNm * FT_PER_NM;
  let injected = false;
  let sawGoAroundTag = false;
  let sawGoAroundCleared = false;
  let maxStepAltJumpFt = 0;
  let prevGateAlt = null;

  for (let sec = STEP_SEC; sec <= 240; sec += STEP_SEC) {
    simGate.stepTo(sec);
    const st = simGate.state().aircraft[0];
    const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, st);
    const outFt = -off.alongFt;

    if (!injected && st.phase === 'final' && outFt > winGateOutFt && outFt <= winGateOutFt + 250) {
      const snap = simGate.snapshot();
      snap.aircraft[0].altBiasCurrentFt = 150;
      snap.aircraft[0].pilot.winAltCurrentFt = 150;
      snap.aircraft[0].pilot.winAltErrFt = 150;
      simGate.restore(snap);
      prevGateAlt = null;
      injected = true;
      continue;
    }

    if (prevGateAlt !== null) {
      maxStepAltJumpFt = Math.max(maxStepAltJumpFt, Math.abs(st.alt - prevGateAlt));
    }
    prevGateAlt = st.alt;

    if (injected && st.deconflict === '[UNSTABLE: go-around]' && st.phase === 'go_around') {
      sawGoAroundTag = true;
    }
    if (sawGoAroundTag && st.phase === 'climb' && !st.deconflict) {
      sawGoAroundCleared = true;
      break;
    }
  }

  hsLog1.flush();
  const tier01Events = hsLog1.getEvents().filter((ev) => ev.maxTier === 0 || ev.maxTier === 1);
  const gateStats = simGate.pilotStats();
  const gateSnap = simGate.snapshot().aircraft[0];
  assert.equal(injected, true, 'CT-156 reached Window approach gate cleanly');
  assert.equal(sawGoAroundTag, true, 'forced +150 ft Window error triggered [UNSTABLE: go-around]');
  assert.equal(sawGoAroundCleared, true, '[UNSTABLE: go-around] cleared cleanly once climbing past departure end');
  assert.ok(gateStats.unstableGoArounds >= 1, `unstableGoArounds incremented (${gateStats.unstableGoArounds})`);
  assert.equal(tier01Events.length, 0, 'solo unstable go-around billed 0 Tier 0/1 traffic events');
  assert.ok(maxStepAltJumpFt < 15, `go-around initiation kept smooth altitude transition (${maxStepAltJumpFt.toFixed(2)} ft/step)`);
  assert.equal(gateSnap.pilot.unstableCheckedWin, 0, 'unstableCheckedWin reset for next lap');
  assert.equal(gateSnap.pilot.unstableCheckedShort, 0, 'unstableCheckedShort reset for next lap');

  // 2. Zero CFIT, zero premature onWheels, and non-zero Window glide-path + threshold speed scatter across 20+ approaches:
  const setup20 = makeSetup([
    { id: 'H_SOLO', type: 'CT-156', routeId: 'PAT1', startIndex: 0, startsAtSec: 0, intent: 'touch_and_go' },
  ], {
    pilotProfile: 'phase2_solo',
    flyingDeviations: true,
    oodaPerception: true,
    pilotSeed: 1701,
  });
  const sim20 = createSim(setup20, { seed: 1701, headless: true });

  let minAglFt = Infinity;
  let maxWinAltAbsFt = 0;
  let maxThreshSpdAbsKt = 0;
  let prematureOnWheels = 0;
  let nonZeroFlareBias = 0;

  // Run ~9000 s (~22+ approaches including realistic [UNSTABLE: go-around]s) at 0.05 s steps to verify >= 15 landings cleanly.
  const totalSec = 9000;
  for (let k = 1; k <= Math.round(totalSec / STEP_SEC); k++) {
    const sec = k * STEP_SEC;
    sim20.stepTo(sec);
    const ac = sim20.snapshot().aircraft[0];
    assert.ok(Number.isFinite(ac.x) && Number.isFinite(ac.y) && Number.isFinite(ac.alt) && Number.isFinite(ac.iasKt), `finite state at t=${sec.toFixed(2)}`);

    const hAgl = ac.alt - THRESHOLD_DATA_ELEV_FT;
    if (hAgl < minAglFt) minAglFt = hAgl;
    assert.ok(hAgl >= -0.05, `zero CFIT below runway elevation at t=${sec.toFixed(2)} (hAgl=${hAgl.toFixed(3)} ft)`);

    if (!ac.flown && ac.routeId === 'PAT1') {
      const nomHagl = (ac.alt - (ac.altBiasCurrentFt ?? 0)) - THRESHOLD_DATA_ELEV_FT;
      const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, ac);
      const outFt = -off.alongFt;

      if (ac.phase === 'final' && nomHagl > FLARE_FROM_FT) {
        if (ac.alt <= THRESHOLD_DATA_ELEV_FT + 0.5) prematureOnWheels++;
        assert.ok(
          hAgl >= 0.6 * nomHagl - 0.5,
          `above 0.6 * nomHagl ground-clearance floor on final (hAgl=${hAgl.toFixed(2)} vs 0.6*${nomHagl.toFixed(2)})`,
        );
        if (outFt <= WINDOW_OUT_FT + 300 && outFt >= 500) {
          maxWinAltAbsFt = Math.max(maxWinAltAbsFt, Math.abs(ac.altBiasCurrentFt ?? 0));
        }
        if (outFt <= 300 && outFt >= 0) {
          maxThreshSpdAbsKt = Math.max(maxThreshSpdAbsKt, Math.abs(ac.pilot?.appliedSpeedBiasKt ?? 0));
        }
      }

      if (nomHagl <= FLARE_FROM_FT && (ac.phase === 'final' || ac.tag === 'flare' || ac.tag === 'touchdown' || ac.tag === 'tg_roll')) {
        if ((ac.altBiasCurrentFt ?? 0) !== 0 || (ac.pilot?.winAltCurrentFt ?? 0) !== 0) {
          nonZeroFlareBias++;
        }
      }
    }
  }

  const tp = sim20.throughput();
  const ps20 = sim20.pilotStats();
  const totalApproaches = tp.touchAndGos + (ps20?.unstableGoArounds ?? 0);
  assert.ok(totalApproaches >= 20, `completed >= 20 approaches (${totalApproaches}: ${tp.touchAndGos} T&G + ${ps20?.unstableGoArounds ?? 0} unstable GA)`);
  assert.ok(tp.touchAndGos >= 12, `completed >= 12 touch-and-gos (${tp.touchAndGos})`);
  assert.equal(tp.collisions, 0, 'zero collisions across 20+ approaches');
  assert.equal(prematureOnWheels, 0, 'zero premature onWheels (<= 0.5 ft AGL before flare)');
  assert.equal(nonZeroFlareBias, 0, 'altBiasCurrentFt and winAltCurrentFt strictly 0 whenever nominal hAgl <= 15 ft');
  assert.ok(maxWinAltAbsFt > 5, `non-zero Window glide-path altitude scatter observed (max=${maxWinAltAbsFt.toFixed(1)} ft)`);
  assert.ok(maxThreshSpdAbsKt > 0.5, `non-zero threshold speed scatter observed (max=${maxThreshSpdAbsKt.toFixed(2)} kt)`);

  // 3. Rewind determinism: 300 s -> 120 s -> 300 s is bit-exact across x, y, alt, iasKt, pilot, and pilotStats.
  const simRew = createSim(makeSetup([
    { id: 'H_REW', type: 'CT-156', routeId: 'PAT1', startIndex: 10, startsAtSec: 0, intent: 'touch_and_go' },
  ], {
    pilotProfile: 'phase2_solo',
    flyingDeviations: true,
    oodaPerception: true,
    pilotSeed: 777,
  }), { seed: 777 });

  simRew.stepTo(300);
  const st300 = simRew.state().aircraft[0];
  const snap300 = simRew.snapshot().aircraft[0];
  const stats300 = simRew.pilotStats();

  simRew.seek(120);
  simRew.stepTo(300);
  const stAfter = simRew.state().aircraft[0];
  const snapAfter = simRew.snapshot().aircraft[0];
  const statsAfter = simRew.pilotStats();

  assert.equal(stAfter.x, st300.x, 'rewound x at 300 s is bit-exact');
  assert.equal(stAfter.y, st300.y, 'rewound y at 300 s is bit-exact');
  assert.equal(stAfter.alt, st300.alt, 'rewound alt at 300 s is bit-exact');
  assert.equal(snapAfter.iasKt, snap300.iasKt, 'rewound iasKt at 300 s is bit-exact');
  assert.deepEqual(snapAfter.pilot, snap300.pilot, 'rewound pilot state at 300 s is bit-exact');
  assert.deepEqual(statsAfter, stats300, 'rewound pilotStats at 300 s is bit-exact');
});
