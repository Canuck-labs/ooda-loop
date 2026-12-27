// Checks: solo Phase 2 pilots vary break point, perch point, and downwind width per lap without triggering spacing tags or Tier 0 Green logs, tight-downwind partial bank compensation visibly overshoots centerline relative to Ideal [OFF] TR-250, and 300 -> 120 -> 300 s rewind is bit-exact.
// Serves: Traffic Pattern Sim Slice 6 (FPO-S7 / TR-257: per-lap discrete break, perch, and downwind-width variations, bankComp final-turn overshoot, and rewind-safe pilotStats KPIs).
// Expected values: FPO-D9 / FPO-F17..F21 / FPO-F23 / FPO-F25 per-lap scatter bounded inside runway/lateral envelopes, zero Tier 0 Green spacing logs for solo variation, visible bankComp = 0.60 tight-downwind centerline overshoot (> 25 ft above TR-250 ideal <= 10 ft rollout), and TR-R21 bit-exact rewind.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim, STEP_SEC } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import { magneticToTrue } from '../../../src/modules/traffic/airfield.js';
import { buildCircuit, buildExtendedDownwind } from '../../../src/modules/traffic/circuit.js';
import { legOffsetsFt } from '../../../src/core/geo.js';

const BASE_PROFILE = BUILT_IN[0].profile;
const WIND_FROM_DEG = magneticToTrue(289);
const WIND_KT = 10;

function makeSetup(aircraft, extra = {}) {
  return {
    name: 'Pilot OODA S6 Discrete Geometry Test',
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

test('Phase 2 Solo scatters break, perch, and downwind width across laps without spacing logs, overshoots final from tight downwind, and rewinds bit-exact', () => {
  const pat1 = BASE_PROFILE.routes.find((r) => r.id === 'PAT1');
  const th = pat1.points[0];
  const dep = pat1.points[1];
  const rwyLenFt = Math.hypot(dep.x - th.x, dep.y - th.y);

  // 1. Tight-downwind partial bankComp final-turn overshoot vs TR-250 Ideal [OFF] (FPO-F19 / TR-257):
  const built = buildCircuit(pat1.points, WIND_FROM_DEG, WIND_KT);
  const ro = built.track.find((p) => p.tag === 'break_rollout');
  assert.ok(ro, 'built circuit has break_rollout point');
  const baseFrom = { x: ro.x, y: ro.y, alt: ro.alt, kias: ro.kt, headingDeg: ro.headingDeg, bankDeg: ro.bankDeg ?? 0 };
  const exactDefault = buildExtendedDownwind(pat1.points, baseFrom, WIND_FROM_DEG, WIND_KT, built.perch, 0, 1000, built.numbers);
  const exactOne = buildExtendedDownwind(pat1.points, baseFrom, WIND_FROM_DEG, WIND_KT, built.perch, 0, 1000, built.numbers, 1.0);
  assert.equal(exactOne.rollout.x, exactDefault.rollout.x, 'bankComp = 1.0 keeps TR-250 rollout x bit-exact');
  assert.equal(exactOne.rollout.y, exactDefault.rollout.y, 'bankComp = 1.0 keeps TR-250 rollout y bit-exact');

  const baseCross = legOffsetsFt(th, dep, baseFrom).crossFt;
  const shiftSign = baseCross < 0 ? 1 : -1;
  const rwyUx = (dep.x - th.x) / rwyLenFt;
  const rwyUy = (dep.y - th.y) / rwyLenFt;
  const tightPos = { x: baseFrom.x + shiftSign * 300 * rwyUy, y: baseFrom.y - shiftSign * 300 * rwyUx };
  const tightFrom = { ...baseFrom, x: tightPos.x, y: tightPos.y };
  const tightCross = legOffsetsFt(th, dep, tightFrom).crossFt;
  assert.ok(Math.abs(Math.abs(tightCross) - (Math.abs(baseCross) - 300)) < 1, 'shifted tightFrom 300 ft closer to centerline');

  const tightIdeal = buildExtendedDownwind(pat1.points, tightFrom, WIND_FROM_DEG, WIND_KT, built.perch, 2000, 1000, built.numbers, 1.0);
  const tightSoloExt = buildExtendedDownwind(pat1.points, tightFrom, WIND_FROM_DEG, WIND_KT, built.perch, 2000, 1000, built.numbers, 0.60);
  const tightSoloZero = buildExtendedDownwind(pat1.points, tightFrom, WIND_FROM_DEG, WIND_KT, built.perch, 0, 1000, built.numbers, 0.60);
  const idealRolloutCrossAbs = Math.abs(legOffsetsFt(th, dep, tightIdeal.rollout).crossFt);
  const soloRolloutCrossAbs = Math.abs(legOffsetsFt(th, dep, tightSoloExt.rollout).crossFt);
  const soloZeroRolloutCrossAbs = Math.abs(legOffsetsFt(th, dep, tightSoloZero.rollout).crossFt);
  const soloFinalEndCrossAbs = Math.abs(legOffsetsFt(th, dep, tightSoloExt.track.at(-1)).crossFt);
  assert.ok(idealRolloutCrossAbs <= 15, `TR-250 bankComp = 1.0 corrects tight downwind onto centerline (${idealRolloutCrossAbs.toFixed(1)} ft)`);
  assert.ok(
    soloRolloutCrossAbs > idealRolloutCrossAbs + 25 && soloRolloutCrossAbs < 400,
    `tight extended downwind bankComp = 0.60 visibly overshoots centerline (${soloRolloutCrossAbs.toFixed(1)} ft vs ${idealRolloutCrossAbs.toFixed(1)} ft)`,
  );
  assert.ok(
    soloZeroRolloutCrossAbs > idealRolloutCrossAbs + 25 && soloZeroRolloutCrossAbs < 400,
    `tight unextended downwind bankComp = 0.60 visibly overshoots centerline (${soloZeroRolloutCrossAbs.toFixed(1)} ft)`,
  );
  assert.ok(soloFinalEndCrossAbs <= 30, `solo overshoot corrects back onto centerline on final (${soloFinalEndCrossAbs.toFixed(1)} ft)`);

  // 2. 8+ lap solo run under phase2_solo vs Ideal [OFF] (FPO-D9, FPO-F17, FPO-F18, FPO-F21, FPO-F23):
  const sampleSoloRun = (extra, durationSec = 4000) => {
    const hotSpotLog = createHotSpotLog({ warmupSec: 0, mode: 'operational' });
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 0, startsAtSec: 0, intent: 'touch_and_go' },
    ], extra), { seed: 7, headless: true, hotSpotLog });

    const breaks = [];
    const perches = [];
    const dwMeans = [];
    let dwCrossSum = 0;
    let dwCrossN = 0;
    let prevPhase = null;
    let sawSpacingTag = false;
    let maxRolloutCrossFt = 0;
    let inFinalRolloutCheck = false;

    for (let t = STEP_SEC; t <= durationSec; t += STEP_SEC) {
      sim.stepTo(t);
      const st = sim.state();
      const a = st.aircraft[0];
      assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.alt), `finite state at t=${t}`);
      if (a.deconflict && a.deconflict.includes('[SPACING:')) sawSpacingTag = true;

      const off = legOffsetsFt(th, dep, a);
      if (a.phase === 'break' && prevPhase === 'initial') {
        breaks.push(off.alongFt);
      }
      if (a.phase === 'downwind') {
        dwCrossSum += off.crossFt;
        dwCrossN++;
      }
      if ((a.phase === 'final_turn' || a.phase === 'final') && prevPhase === 'downwind') {
        perches.push(-off.alongFt);
        if (dwCrossN > 0) {
          dwMeans.push(dwCrossSum / dwCrossN);
          dwCrossSum = 0;
          dwCrossN = 0;
        }
        inFinalRolloutCheck = true;
      }
      if (inFinalRolloutCheck && a.phase === 'final' && Math.abs(a.bankDeg ?? 0) <= 2) {
        maxRolloutCrossFt = Math.max(maxRolloutCrossFt, Math.abs(off.crossFt));
        inFinalRolloutCheck = false;
      }
      prevPhase = a.phase;
    }

    hotSpotLog.flush();
    const greenSpacingEvents = hotSpotLog.getEvents().filter(
      (ev) => ev.kind === 'spacing' && (ev.move === 'extend_downwind' || ev.move === 'break_later'),
    );
    return {
      breaks,
      perches,
      dwMeans,
      sawSpacingTag,
      greenSpacingEvents,
      maxRolloutCrossFt,
      stats: sim.pilotStats(),
      landings: sim.throughput().touchAndGos,
    };
  };

  const idealRun = sampleSoloRun({ pilotProfile: 'ideal', flyingDeviations: false, oodaPerception: false }, 1000);
  // Generous 5,500 s horizon so >= 8 touch-and-go landings complete alongside realistic TR-258 unstable go-arounds.
  const soloRun = sampleSoloRun({ pilotProfile: 'phase2_solo', pilotSeed: 7, flyingDeviations: true, oodaPerception: true }, 5500);

  assert.equal(idealRun.stats.perchSpreadCount, 0, 'Ideal [OFF] leaves pilotStats perchSpreadCount at 0');
  assert.equal(idealRun.stats.altErrSamples, 0, 'Ideal [OFF] leaves pilotStats altErrSamples at 0');
  assert.ok(soloRun.landings >= 8, `completed >= 8 solo laps (${soloRun.landings})`);
  assert.ok(soloRun.breaks.length >= 8, `observed >= 8 breaks (${soloRun.breaks.length})`);
  assert.ok(soloRun.perches.length >= 8, `observed >= 8 perches (${soloRun.perches.length})`);
  assert.ok(soloRun.dwMeans.length >= 8, `observed >= 8 downwinds (${soloRun.dwMeans.length})`);

  const spanOf = (arr) => Math.max(...arr) - Math.min(...arr);
  assert.ok(soloRun.breaks.every((b) => b >= 0 && b <= rwyLenFt), 'every break stays within [threshold, departure end]');
  assert.ok(spanOf(soloRun.breaks) >= 200, `solo break varies across laps (span ${spanOf(soloRun.breaks).toFixed(0)} ft)`);
  assert.ok(spanOf(soloRun.perches) >= 200, `solo perch varies across laps (span ${spanOf(soloRun.perches).toFixed(0)} ft)`);
  assert.ok(spanOf(soloRun.dwMeans) >= 150, `solo downwind width varies across laps (span ${spanOf(soloRun.dwMeans).toFixed(0)} ft)`);

  const idealMeanDw = idealRun.dwMeans.reduce((s, v) => s + v, 0) / idealRun.dwMeans.length;
  const maxDwDelta = Math.max(...soloRun.dwMeans.map((v) => Math.abs(v - idealMeanDw)));
  assert.ok(maxDwDelta <= 550, `solo downwind stays safely bounded around Ideal (${maxDwDelta.toFixed(0)} ft)`);
  assert.ok(soloRun.maxRolloutCrossFt < 1200, `solo final rollout sanity bound (< 1,200 ft: ${soloRun.maxRolloutCrossFt.toFixed(0)} ft)`);
  assert.equal(soloRun.sawSpacingTag, false, 'solo variations never display [SPACING: ...] label');
  assert.equal(soloRun.greenSpacingEvents.length, 0, 'solo variations emit zero Tier 0 Green spacing events');
  assert.ok(soloRun.stats.perchSpreadCount >= 8 && soloRun.stats.perchSpreadFt > 0, `perchSpreadFt populated (${soloRun.stats.perchSpreadFt.toFixed(0)} ft)`);
  assert.ok(soloRun.stats.altErrSamples > 0 && soloRun.stats.altRmsFt > 0, `altRmsFt populated (${soloRun.stats.altRmsFt.toFixed(0)} ft)`);

  // 3. Bit-exact rewind determinism (300 -> 120 -> 300 s, non-headless):
  const rewindSetup = makeSetup([
    { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 0, startsAtSec: 0, intent: 'touch_and_go' },
    { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 0, startsAtSec: 45, intent: 'touch_and_go' },
  ], { pilotProfile: 'phase2_solo', pilotSeed: 42, flyingDeviations: true, oodaPerception: true });

  const simDirect = createSim(rewindSetup, { seed: 42, headless: false });
  simDirect.stepTo(300);

  const simRewind = createSim(rewindSetup, { seed: 42, headless: false });
  simRewind.stepTo(300);
  simRewind.seek(120);
  simRewind.stepTo(300);

  assert.deepEqual(simRewind.state(), simDirect.state(), '300 -> 120 -> 300 s rewind matches direct state bit-exact');
  assert.deepEqual(simRewind.snapshot(), simDirect.snapshot(), '300 -> 120 -> 300 s rewind matches direct snapshot bit-exact');
  assert.deepEqual(simRewind.throughput(), simDirect.throughput(), '300 -> 120 -> 300 s rewind matches direct throughput bit-exact');
  assert.deepEqual(simRewind.pilotStats(), simDirect.pilotStats(), '300 -> 120 -> 300 s rewind matches direct pilotStats bit-exact');
});
