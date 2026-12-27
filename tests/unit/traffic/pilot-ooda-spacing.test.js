// Checks: Phase 2 Solo pilots scatter their 2,000 ft final spacing judgement on both sides of Ideal [OFF] while holding one consistent draw per pass, emergently perch ahead of an unsighted straight-in near the perch instead of extending blindly, and rewind bit-exact.
// Serves: Traffic Pattern Sim Slice 5 (FPO-S6 / TR-256: probabilistic 2,000 ft spacing judgement, emergent unseen perchRoll, residual blunder tail, and rewind determinism).
// Expected values: WFO AL6.2 / TR-R18 2,000 ft day final-spacing aim, TR-74 / FPO-D7 / FPO-F16 emergent perch_anyway and once-per-pass spacing draw invariance, and TR-R21 bit-exact rewind.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import { magneticToTrue } from '../../../src/modules/traffic/airfield.js';
import { EVADE, spacingExtensionFt } from '../../../src/modules/traffic/evade.js';
import { perceivedSpacingFt } from '../../../src/modules/traffic/pilot-brain.js';
import { legOffsetsFt } from '../../../src/core/geo.js';

const BASE_PROFILE = BUILT_IN[0].profile;
const PAT1_POINTS = BASE_PROFILE.routes.find((r) => r.id === 'PAT1').points;
const PAT1_TH = PAT1_POINTS[0];
const PAT1_DEP = PAT1_POINTS[1];

function makeSetup(aircraft, extra = {}) {
  return {
    name: 'Pilot OODA S5 Spacing Test',
    anchor: structuredClone(BASE_PROFILE.anchor),
    routes: structuredClone(BASE_PROFILE.routes),
    aircraft,
    routeOptions: { flyRoundedTurns: true, radiusFromG: true, manualRadiusFt: 1800, trueArcs: true, straightInTurnsForWind: true },
    conflictLimits: { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 },
    stackedLimits: { latFt: 1500, vertFt: 600 },
    windFromDeg: magneticToTrue(289),
    windKt: 10,
    deconflict: true,
    randomize: false,
    ...extra,
  };
}

test('Phase 2 Solo 2,000 ft spacing scatters on both sides of Ideal once per pass, perches ahead of an unsighted straight-in, and rewinds bit-exact', () => {
  // 1. Probabilistic range & closure perception math + Ideal [OFF] >= 2,000 ft invariant (FPO-D7):
  assert.equal(perceivedSpacingFt(EVADE.finalSpacingFt, 0), 2000, 'zero rangeErr gives exact 2,000 ft target');
  assert.ok(perceivedSpacingFt(EVADE.finalSpacingFt, 0.22) < 1700, 'positive rangeErr shrinks perceived spacing target');
  assert.ok(perceivedSpacingFt(EVADE.finalSpacingFt, -0.22) > 2350, 'negative rangeErr enlarges perceived spacing target');
  {
    const linearLeader = (rateScale) => ({
      distAt: (sec) => Math.max(0, 6000 - 140 * sec),
      ...(rateScale !== undefined ? { perceivedRateScale: rateScale } : {}),
    });
    const baseAsk = { rolloutSec: 0, rolloutFt: 4500, downwindGsFtps: 200, finalGsFtps: 200 };
    const extIdeal = spacingExtensionFt({ ...baseAsk, leaders: [linearLeader()], minSpacingFt: 2000 });
    const extUnderClose = spacingExtensionFt({ ...baseAsk, leaders: [linearLeader(1.35)], minSpacingFt: 2000 });
    const extOverClose = spacingExtensionFt({ ...baseAsk, leaders: [linearLeader(0.75)], minSpacingFt: 2000 });
    assert.ok(extIdeal > 0, `Ideal needs positive extension (${extIdeal} ft)`);
    assert.ok(extUnderClose < extIdeal, `underestimating closure (perceivedRateScale > 1) extends less (${extUnderClose} < ${extIdeal})`);
    assert.ok(extOverClose > extIdeal, `overestimating closure (perceivedRateScale < 1) extends more (${extOverClose} > ${extIdeal})`);
  }

  // 2. Live downwind spacing under Ideal [OFF] vs phase2_solo (oodaPerception: true):
  //    Ideal [OFF] keeps >= 2,000 ft separation on final; phase2_solo scatters extensions BOTH shorter
  //    and longer than Ideal across seeds, while holding its once-per-pass draw constant across 0.5 s ticks.
  const runSpacingPair = (extra, simSeed = 1) => {
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 10, startsAtSec: 0, intent: 'touch_and_go' },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 10, startsAtSec: 6, intent: 'touch_and_go' },
    ], extra), { seed: simSeed, headless: true });

    let extendFt = null;
    let minFinalSepFt = Infinity;
    let firstDraw = null;
    let stayedConstantOnPass = true;
    let clearedAfterPass = false;

    for (let t = 0.5; t <= 160; t += 0.5) {
      sim.stepTo(t);
      const st = sim.state().aircraft;
      const h1 = st.find((a) => a.id === 'H1');
      const h2 = st.find((a) => a.id === 'H2');
      const sn2 = sim.snapshot().aircraft.find((a) => a.id === 'H2');

      if (sn2.pilot) {
        if (sn2.pilot.spacingDrawn === 1) {
          const cur = [sn2.pilot.spacingRangeErr, sn2.pilot.spacingClosureErr, sn2.pilot.spacingBlunder];
          if (!firstDraw) firstDraw = cur;
          else if (sn2.pilot.passNum === 0 && (cur[0] !== firstDraw[0] || cur[1] !== firstDraw[1] || cur[2] !== firstDraw[2])) {
            stayedConstantOnPass = false;
          }
        } else if (firstDraw && sn2.pilot.passNum >= 1) {
          clearedAfterPass = true;
        }
      }

      if (extendFt === null && sn2.spacing?.deconflict?.move === 'extend_downwind') {
        extendFt = sn2.spacing.deconflict.extendFt;
      }
      // Measure final spacing while leader H1 is short of threshold (where spacingExtensionFt stops checking before flare).
      if (h1 && h2 && h1.phase === 'final' && h2.phase === 'final' && legOffsetsFt(PAT1_TH, PAT1_DEP, h1).alongFt < 0) {
        minFinalSepFt = Math.min(minFinalSepFt, Math.hypot(h1.x - h2.x, h1.y - h2.y));
      }
    }
    return { extendFt, minFinalSepFt, firstDraw, stayedConstantOnPass, clearedAfterPass };
  };

  const ideal = runSpacingPair({ pilotProfile: 'ideal', flyingDeviations: false, oodaPerception: false }, 1);
  assert.ok(ideal.extendFt > 0, `Ideal [OFF] extends downwind cleanly (${ideal.extendFt} ft)`);
  assert.ok(ideal.minFinalSepFt >= EVADE.finalSpacingFt - 100,
    `Ideal [OFF] maintains >= 2,000 ft (-100 ft shared margin) on final before leader crosses threshold (${Math.round(ideal.minFinalSepFt)} ft)`);

  const shortSeeds = [];
  const longSeeds = [];
  for (let s = 1; s <= 18; s++) {
    const r = runSpacingPair({ pilotProfile: 'phase2_solo', flyingDeviations: false, oodaPerception: true, pilotSeed: s }, s);
    assert.equal(r.stayedConstantOnPass, true, `seed ${s}: once-per-pass spacing draw stayed invariant across 0.5 s ticks (FPO-F16)`);
    if (r.firstDraw) assert.equal(r.clearedAfterPass, true, `seed ${s}: pass draw cleared & passNum incremented after pass`);
    if (r.extendFt !== null && r.extendFt < ideal.extendFt) shortSeeds.push(r.extendFt);
    if (r.extendFt !== null && r.extendFt > ideal.extendFt) longSeeds.push(r.extendFt);
  }
  assert.ok(shortSeeds.length >= 1, `phase2_solo produces extensions shorter than Ideal ${ideal.extendFt} ft (got ${shortSeeds.join(',')})`);
  assert.ok(longSeeds.length >= 1, `phase2_solo produces extensions longer than Ideal ${ideal.extendFt} ft (got ${longSeeds.join(',')})`);

  // 3. Emergent unseen-leader perchRoll = 'perch' (FPO-F16):
  //    Downwind follower unaware of incoming straight-in does not stamp perchRoll early, then stamps
  //    landing.perchRoll === 'perch' near the perch and logs perch_anyway with pilotError: 'unsighted_perch'.
  {
    const log = createHotSpotLog({ warmupSec: 0, mode: 'operational' });
    const simUnseen = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 10, startsAtSec: 0, intent: 'touch_and_go' },
      { id: 'S1', type: 'CT-156', routeId: 'ENT2', startIndex: 4, startsAtSec: 10, intent: 'touch_and_go' },
    ], {
      pilotProfile: 'phase2_solo',
      flyingDeviations: false,
      oodaPerception: true,
      proceduresOnly: true,
      pilotSeed: 1,
    }), { seed: 1, headless: true, hotSpotLog: log });

    let stampedAtT = null;
    let sawExtend = false;
    for (let t = 0.5; t <= 120; t += 0.5) {
      simUnseen.stepTo(t);
      const sn1 = simUnseen.snapshot().aircraft.find((a) => a.id === 'H1');
      if (t <= 10.0) {
        assert.equal(sn1.landing?.perchRoll, undefined, 'early downwind must not prematurely stamp perchRoll');
      }
      if (sn1.landing?.perchRoll === 'perch' && stampedAtT === null) stampedAtT = t;
      if (sn1.spacing?.deconflict?.move === 'extend_downwind') sawExtend = true;
    }
    log.flush();
    assert.ok(stampedAtT !== null && stampedAtT > 12, `unseen straight-in stamped emergent perchRoll near perch (t=${stampedAtT} s)`);
    assert.equal(sawExtend, false, 'follower unaware of straight-in perched instead of extending');
    const perchEv = log.getEvents().find((e) => e.primaryKind === 'perch_anyway' || e.moves?.includes('perch_anyway'));
    assert.ok(perchEv && perchEv.hasPilotError === true && perchEv.trigger?.meta?.pilotError === 'unsighted_perch',
      'HotSpotLog records emergent perch_anyway with pilotError === "unsighted_perch"');
  }

  // 4. Rewind determinism (FPO-F20): 300 s -> seek(120) -> stepTo(300) matches bit-exact.
  {
    const simRew = createSim(makeSetup([
      ...structuredClone(BASE_PROFILE.aircraft),
      { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 0, startsAtSec: 20 },
      { id: 'G2', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 5, startsAtSec: 60 },
    ], {
      pilotProfile: 'phase2_solo',
      flyingDeviations: true,
      oodaPerception: true,
      proceduresOnly: false,
      pilotSeed: 55,
    }), { seed: 55 });

    simRew.stepTo(300);
    const snapFwd = simRew.snapshot().aircraft.map((a) => ({
      id: a.id,
      x: a.x,
      y: a.y,
      alt: a.alt,
      pilot: a.pilot ? {
        passNum: a.pilot.passNum,
        spacingDrawn: a.pilot.spacingDrawn,
        spacingRangeErr: a.pilot.spacingRangeErr,
        spacingClosureErr: a.pilot.spacingClosureErr,
        spacingBlunder: a.pilot.spacingBlunder,
      } : null,
      perchRoll: a.landing?.perchRoll ?? null,
    }));
    for (const ac of snapFwd) {
      if (!ac.pilot) continue;
      for (const [k, v] of Object.entries(ac.pilot)) {
        assert.ok(Number.isFinite(v), `pilot.${k} must stay finite (got ${v})`);
      }
    }

    simRew.seek(120);
    simRew.stepTo(300);
    const snapRew = simRew.snapshot().aircraft.map((a) => ({
      id: a.id,
      x: a.x,
      y: a.y,
      alt: a.alt,
      pilot: a.pilot ? {
        passNum: a.pilot.passNum,
        spacingDrawn: a.pilot.spacingDrawn,
        spacingRangeErr: a.pilot.spacingRangeErr,
        spacingClosureErr: a.pilot.spacingClosureErr,
        spacingBlunder: a.pilot.spacingBlunder,
      } : null,
      perchRoll: a.landing?.perchRoll ?? null,
    }));
    assert.deepEqual(snapRew, snapFwd, 'rewound x/y/alt and pilot spacing pass state match 300 s forward run bit-exact');
  }
});
