// Checks: a low-wing CT-156 ignores unacquired traffic in its 22-deg belly blind cone (zero fake Layer 1/2 saves) until visible past startle latency, coasts briefly through turn occlusion before dropping, hears CYMJ VHF radio self-calls within 3 NM unless stepped on, receives billed Purple Tier 2a Tower traffic calls when Tower is ON (zero when OFF), and rewinds bit-exact.
// Serves: Traffic Pattern Sim Slice 4 (FPO-S4 + FPO-S5 / TR-255: full-circuit awareness maps, track coast, Layer 1/2 visual gates, CYMJ VHF radio bus, and billed Tower tower_traffic_call).
// Expected values: 22-deg low-wing blind cone (TR-222 est.), 2 NM visual range & ±150-deg FOV (TR-241 est.), 9 s Phase 2 Solo coast & 1.9 s startle latency (Sec 2 est.), 3 NM / 3.0 s single-channel CYMJ VHF radio & Tier 2a Tower traffic calls (FPO-D4/D5 est.), and bit-exact rewind (TR-R21).

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import { magneticToTrue } from '../../../src/modules/traffic/airfield.js';
import { FT_PER_NM } from '../../../src/core/units.js';
import { PILOT_PROFILES } from '../../../src/modules/traffic/pilot-profiles.js';
import { initPilotState } from '../../../src/modules/traffic/pilot-brain.js';
import {
  updateCircuitAwareness,
  isPilotTracked,
  isPilotAwareL1,
  isPilotAwareL2,
  stampPilotCue,
} from '../../../src/modules/traffic/pilot-ooda.js';
import { freeze, decide, findUnawareConflictsForTower, isOccludedByLowWing } from '../../../src/modules/traffic/deconflict.js';

const BASE_PROFILE = BUILT_IN[0].profile;

function makeSetup(aircraft, extra = {}) {
  return {
    name: 'Pilot OODA S4 Awareness & Radio Test',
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

test('OODA blind cone & startle gate, track coast, CYMJ VHF radio bus, billed Tower traffic calls, and bit-exact rewind', () => {
  const limits = { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 };

  // 1. Blind cone + Layer 2 startle gate (FPO-F14) and Track Coast (FPO-D6):
  //    CT-156 (H1) level westbound at 3,500 ft; CT-102B (G1) climbing from 3,200 -> 3,550 ft over 1,000 ft (~5 s),
  //    entering < 200 ft vertical separation within <= 4 s (Layer 2 window).
  {
    const routeH = {
      id: 'TEST_H_DW',
      kind: 'pattern',
      points: [
        { x: 0, y: 0, alt: 3500, kt: 120, phase: 'downwind' },
        { x: -12000, y: 0, alt: 3500, kt: 120, phase: 'downwind' },
      ],
    };
    const routeG = {
      id: 'TEST_G_CLB',
      kind: 'flown',
      points: [
        { x: 0, y: -200, alt: 3200, kt: 120, phase: 'climb' },
        { x: -1200, y: -200, alt: 3550, kt: 120, phase: 'climb' },
        { x: -12000, y: -200, alt: 3550, kt: 120, phase: 'climb' },
      ],
    };
    const mkPair = () => {
      const h = {
        id: 'H1', type: 'CT-156', active: true, landed: false, startsAt: 0,
        x: 0, y: 0, alt: 3500, distFt: 0, gsKt: 120, iasKt: 120,
        trackDeg: 270, headingDeg: 270, bankDeg: 0, phase: 'downwind',
        pilot: initPilotState('phase2_solo', 'H1'),
      };
      const g = {
        id: 'G1', type: 'CT-102B', active: true, landed: false, startsAt: 0,
        x: 0, y: -200, alt: 3200, distFt: 0, gsKt: 120, iasKt: 120,
        trackDeg: 270, headingDeg: 270, bankDeg: 0, phase: 'climb',
        pilot: initPilotState('phase2_solo', 'G1'),
      };
      return { h, g };
    };
    const awarenessFor = (pair, t) => ({
      isTracked: (actorId, otherId) => isPilotTracked(actorId === 'H1' ? pair.h : pair.g, otherId, t),
      canActL1: (actorId, otherId) => isPilotAwareL1(actorId === 'H1' ? pair.h : pair.g, otherId, t),
      canActL2: (actorId, otherId) => isPilotAwareL2(actorId === 'H1' ? pair.h : pair.g, otherId, t),
    });

    // 1a. G1 sits 300 ft below and 200 ft left (~56 deg below H1's low wing > 22 deg blind cone):
    //     neither Layer 1 nor Layer 2 makes a fake blind-spot save for H1.
    const pair1 = mkPair();
    assert.equal(isOccludedByLowWing(pair1.h, pair1.g, 22), true, 'G1 starts inside H1 22-deg low-wing blind cone');
    updateCircuitAwareness([pair1.h, pair1.g], 10.0, 0.5, 20, 77);
    assert.equal(pair1.h.seenFirst.G1, undefined, 'blind-cone target must not be acquired');
    assert.equal(pair1.h.visSince.G1, undefined, 'blind-cone target must not start visibility timer');
    const frzBlind = freeze(
      [pair1.h, pair1.g],
      (a) => ({ route: a.id === 'H1' ? routeH : routeG, options: {} }),
      (a) => (a.id === 'H1' ? routeH : routeG),
    );
    const decBlind = decide(frzBlind, limits, { oodaPerception: true, awareness: awarenessFor(pair1, 10.0) });
    assert.equal(decBlind.some((d) => d.id === 'H1'), false,
      'unacquired blind-cone conflict produces zero fake Layer 1 or Layer 2 moves for H1');

    // 1b. Once G1 is unobstructed (1,000 ft left -> ~16.7 deg below wing < 22 deg cone) and continuously visible
    //     for >= startleSec (1.9 s for Phase 2 Solo), Layer 2 activates; before startleSec it stays quiet.
    pair1.g.y = -1000;
    assert.equal(isOccludedByLowWing(pair1.h, pair1.g, 22), false, 'target at 16.7 deg below wing is outside 22-deg blind cone');
    updateCircuitAwareness([pair1.h, pair1.g], 11.0, 0.5, 22, 999);
    // Guarantee testing pure startle-timer L2 gate even if random draw did not acquire on first tick:
    delete pair1.h.seenFirst.G1;
    delete pair1.h.seenLast.G1;
    assert.equal(pair1.h.visSince.G1, 11.0, 'visible target starts continuous visSince timer');
    assert.equal(isPilotAwareL2(pair1.h, 'G1', 12.0), false, 'before 1.9 s startleSec, Layer 2 stays gated');
    assert.equal(isPilotAwareL2(pair1.h, 'G1', 13.0), true, 'at >= 1.9 s continuous visibility, Layer 2 startle gate opens');
    pair1.g.y = -200; // restore collision course while preserving visSince=11.0 to verify Layer 2 decision firing
    const frzStartle = freeze(
      [pair1.h, pair1.g],
      (a) => ({ route: a.id === 'H1' ? routeH : routeG, options: {} }),
      (a) => (a.id === 'H1' ? routeH : routeG),
    );
    const decStartle = decide(frzStartle, limits, { oodaPerception: true, awareness: awarenessFor(pair1, 13.0) });
    assert.equal(decStartle.some((d) => d.id === 'H1' && d.layer === 'skill'), true,
      'once visible >= startleSec, H1 executes Layer 2 skill evasion');

    // 2. Track Coast (FPO-D6): acquired target enters 22-deg occlusion (< 9.0 s coastSec) -> stays tracked and
    //    drives Layer 1 avoidance; once occluded > 9.0 s coastSec -> drops cleanly.
    const pair2 = mkPair();
    pair2.g.type = 'CT-156'; // same pattern so H1 (3,500 ft) > G1 (3,200 ft) is the Layer 1 giver ("higher aircraft moves")
    const coastSec = PILOT_PROFILES.phase2_solo.ooda.coastSec;
    stampPilotCue(pair2.h, 'G1', 20.0);
    // Keep G1 visible until t = 23.0 s (past 2.6 s decideSec), then put G1 into H1's 22-deg blind cone.
    pair2.g.y = -1000;
    updateCircuitAwareness([pair2.h, pair2.g], 23.0, 0.5, 46, 1);
    assert.equal(isPilotAwareL1(pair2.h, 'G1', 23.0), true, 'acquired target is L1-aware past decideSec');

    pair2.g.y = -200; // occluded inside 22-deg blind cone
    updateCircuitAwareness([pair2.h, pair2.g], 27.0, 0.5, 54, 1); // 4.0 s occluded < 9.0 s coastSec
    assert.equal(pair2.h.visSince.G1, undefined, 'occluded target clears visSince');
    assert.equal(isPilotTracked(pair2.h, 'G1', 27.0), true, 'target occluded < coastSec remains tracked via track coast');
    assert.equal(isPilotAwareL1(pair2.h, 'G1', 27.0), true, 'coasted track stays L1-aware inside coastSec');
    const frzCoast = freeze(
      [pair2.h, pair2.g],
      (a) => ({ route: a.id === 'H1' ? routeH : routeG, options: {} }),
      (a) => (a.id === 'H1' ? routeH : routeG),
    );
    const decCoast = decide(frzCoast, limits, { oodaPerception: true, awareness: awarenessFor(pair2, 27.0) });
    assert.equal(decCoast.some((d) => d.id === 'H1' && d.layer === 'rules'), true,
      'coasted track within coastSec still triggers Layer 1 give-way move');

    // Advance occluded past coastSec (32.5 - 23.0 = 9.5 s > 9.0 s) -> dropped!
    updateCircuitAwareness([pair2.h, pair2.g], 23.0 + coastSec + 0.5, 0.5, 65, 1);
    assert.equal(pair2.h.seenFirst.G1, undefined, 'expired track drops seenFirst');
    assert.equal(pair2.h.seenLast.G1, undefined, 'expired track drops seenLast');
    assert.equal(isPilotTracked(pair2.h, 'G1', 23.0 + coastSec + 0.5), false, 'expired track is no longer tracked');

    // Audit #1: Tower does NOT emit tower_traffic_call when giver already tracks target mid-decideSec
    // (isPilotTracked === true, isPilotAwareL1 === false), whereas an untracked conflict IS flagged.
    const untrackedConflicts = findUnawareConflictsForTower(frzCoast, limits, {
      oodaPerception: true,
      awareness: awarenessFor(pair2, 35.0),
    });
    assert.equal(untrackedConflicts.some((c) => c.giverId === 'H1' && c.holderId === 'G1'), true,
      'untracked Layer 1 conflict is flagged for Tower traffic call');
    stampPilotCue(pair2.h, 'G1', 35.0);
    assert.equal(isPilotTracked(pair2.h, 'G1', 35.5), true, 'cued target is tracked mid-decideSec');
    assert.equal(isPilotAwareL1(pair2.h, 'G1', 35.5), false, 'cued target is not yet L1-aware mid-decideSec');
    const midDecideConflicts = findUnawareConflictsForTower(frzCoast, limits, {
      oodaPerception: true,
      awareness: awarenessFor(pair2, 35.5),
    });
    assert.equal(midDecideConflicts.some((c) => c.giverId === 'H1' && c.holderId === 'G1'), false,
      'already-tracked conflict mid-decideSec does NOT emit redundant tower_traffic_call');
  }

  // 3. CYMJ VHF Radio Bus: clear pilot self-call cues aircraft within 3 NM (not outside 3 NM);
  //    overlapping transmission within 3.0 s steps on the channel without cueing.
  {
    const simRadio = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 6, startsAtSec: 0 }, // outer downwind -> turns onto initial
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 0 }, // Perch -> Window (2.1-2.8 NM away: outside 2 NM visual, inside 3 NM VHF)
      { id: 'H3', type: 'CT-156', routeId: 'ENT1', startIndex: 0, startsAtSec: 0 }, // Entry Start (> 7 NM away, outside 3 NM)
    ], {
      deconflict: false,
      proceduresOnly: true,
      pilotProfile: 'exp_ip', // very rare distraction (~1.6%) for clean radio-cue verification
      flyingDeviations: false,
      oodaPerception: true,
      pilotSeed: 42,
    }), { seed: 42 });

    let h1CallT = null;
    for (let s = 0.5; s <= 60; s += 0.5) {
      simRadio.stepTo(s);
      const comms = simRadio.comms();
      const call = comms.find((c) => c.speaker === 'H1' && c.kind === 'pilot_initial');
      if (call) {
        h1CallT = call.t;
        assert.equal(call.steppedOn, false, 'uncontested H1 initial call is clear');
        const snap = simRadio.snapshot().aircraft;
        const h2 = snap.find((a) => a.id === 'H2');
        const h3 = snap.find((a) => a.id === 'H3');
        const dist12 = Math.hypot(h2.x - snap.find((a) => a.id === 'H1').x, h2.y - snap.find((a) => a.id === 'H1').y);
        const dist13 = Math.hypot(h3.x - snap.find((a) => a.id === 'H1').x, h3.y - snap.find((a) => a.id === 'H1').y);
        assert.ok(dist12 < 3 * FT_PER_NM, `H2 is within 3 NM radio cue radius (${(dist12 / FT_PER_NM).toFixed(2)} NM)`);
        assert.ok(dist13 > 3 * FT_PER_NM, `H3 is beyond 3 NM radio cue radius (${(dist13 / FT_PER_NM).toFixed(2)} NM)`);
        if (!h2.pilot.distracted) {
          assert.equal(h2.seenFirst.H1, h1CallT, 'pilot radio self-call cues nearby aircraft within 3 NM');
        }
        assert.equal(h3.seenFirst.H1, undefined, 'distant aircraft (> 3 NM) is not cued by VHF self-call');
        break;
      }
    }
    assert.ok(h1CallT !== null, 'H1 transmitted initial call on VHF bus');

    // Overlapping call within 3.0 s steps on channel and does NOT cue listeners.
    const simStep = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 6, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 6, startsAtSec: 1.0 },
      { id: 'H3', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 0 }, // Perch -> Window (outside 2 NM visual, inside 3 NM VHF)
    ], {
      deconflict: false,
      proceduresOnly: true,
      pilotProfile: 'exp_ip',
      flyingDeviations: false,
      oodaPerception: true,
      pilotSeed: 42,
    }), { seed: 42 });

    let sawSteppedOn = false;
    for (let s = 0.5; s <= 60; s += 0.5) {
      simStep.stepTo(s);
      const stepped = simStep.comms().find((c) => c.speaker === 'H2' && c.steppedOn === true);
      if (stepped) {
        sawSteppedOn = true;
        const h3 = simStep.snapshot().aircraft.find((a) => a.id === 'H3');
        assert.equal(h3.seenFirst.H2, undefined, 'stepped-on transmission must not cue receiving pilots');
        break;
      }
    }
    assert.equal(sawSteppedOn, true, 'simultaneous VHF call within 3.0 s records stepped-on collision');
    assert.ok(simStep.radioStats().steppedOnCount >= 1, 'radioStats increments steppedOnCount');
  }

  // 4. Billed Tower tower_traffic_call (FPO-D5): Tower ON issues Purple Tier 2a traffic point-out for an
  //    unaware conflicting pair, while Tower OFF emits zero Tower calls.
  {
    const mkStackedConflictSetup = (proceduresOnly) => makeSetup([
      { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 3, startsAtSec: 0, intent: 'touch_and_go' },
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 0, intent: 'touch_and_go' },
    ], {
      deconflict: true,
      proceduresOnly,
      towerFlyThroughStackedBreak: false,
      pilotProfile: 'phase2_solo',
      flyingDeviations: false,
      oodaPerception: true,
      pilotSeed: 11,
    });

    const logOn = createHotSpotLog({ warmupSec: 0, mode: 'operational' });
    const simOn = createSim(mkStackedConflictSetup(false), { seed: 11, headless: true, hotSpotLog: logOn });
    simOn.stepTo(220);
    logOn.flush();
    const towerCallsOn = simOn.comms().filter((c) => c.kind === 'tower_traffic_call');
    const hitlEvsOn = logOn.getEvents().filter((e) => e.primaryKind === 'tower_traffic_call');
    assert.ok(towerCallsOn.length >= 1, 'Tower ON emits tower_traffic_call on CYMJ VHF radio bus');
    assert.equal(towerCallsOn[0].role, 'tower');
    assert.equal(towerCallsOn[0].speaker, 'TOWER');
    assert.ok(hitlEvsOn.length >= 1 && hitlEvsOn[0].maxTier === 2 && hitlEvsOn[0].hasTowerHitl === true,
      'Tower ON tower_traffic_call bills Purple Tier 2a (maxTier === 2, hasTowerHitl === true)');

    const logOff = createHotSpotLog({ warmupSec: 0, mode: 'operational' });
    const simOff = createSim(mkStackedConflictSetup(true), { seed: 11, headless: true, hotSpotLog: logOff });
    simOff.stepTo(220);
    logOff.flush();
    const towerCallsOff = simOff.comms().filter((c) => c.kind === 'tower_traffic_call');
    const hitlEvsOff = logOff.getEvents().filter((e) => e.primaryKind === 'tower_traffic_call' || e.towerHitlKinds?.includes('tower_traffic_call'));
    assert.equal(towerCallsOff.length, 0, 'Tower OFF emits zero tower_traffic_call transmissions');
    assert.equal(hitlEvsOff.length, 0, 'Tower OFF logs zero tower_traffic_call HITL events');
  }

  // 5. Rewind Safety & OFF Isolation:
  //    300 s -> rewind 120 s -> re-run 300 s reproduces bit-exact seenFirst, seenLast, visSince, comms, radioStats;
  //    toggling oodaPerception OFF mid-run clears seenFirst/seenLast/visSince cleanly.
  {
    const setupRew = makeSetup([
      ...structuredClone(BASE_PROFILE.aircraft),
      { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 0, startsAtSec: 20 },
      { id: 'G2', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 5, startsAtSec: 60 },
    ], {
      deconflict: true,
      proceduresOnly: false,
      pilotProfile: 'phase2_solo',
      flyingDeviations: true,
      oodaPerception: true,
      pilotSeed: 55,
    });
    const simRew = createSim(setupRew, { seed: 55 });
    simRew.stepTo(300);
    const snapFwd = simRew.snapshot().aircraft.map((a) => ({
      id: a.id,
      seenFirst: a.seenFirst ?? null,
      seenLast: a.seenLast ?? null,
      visSince: a.visSince ?? null,
    }));
    const commsFwd = simRew.comms();
    const radioFwd = simRew.radioStats();
    assert.ok(radioFwd.callCount > 0, '300 s busy run generated real VHF radio calls');
    for (const ac of snapFwd) {
      for (const map of [ac.seenFirst, ac.seenLast, ac.visSince]) {
        if (!map) continue;
        for (const v of Object.values(map)) {
          assert.ok(Number.isFinite(v) && v >= 0, 'awareness map stores strictly finite non-negative timestamps');
        }
      }
    }

    simRew.seek(120);
    simRew.stepTo(300);
    const snapRew = simRew.snapshot().aircraft.map((a) => ({
      id: a.id,
      seenFirst: a.seenFirst ?? null,
      seenLast: a.seenLast ?? null,
      visSince: a.visSince ?? null,
    }));
    assert.deepEqual(snapRew, snapFwd, 'rewound seenFirst/seenLast/visSince at 300 s match forward run bit-exact');
    assert.deepEqual(simRew.comms(), commsFwd, 'rewound comms() match forward run bit-exact');
    assert.deepEqual(simRew.radioStats(), radioFwd, 'rewound radioStats() match forward run bit-exact');

    // Toggle oodaPerception OFF mid-run -> deletes seenFirst, seenLast, visSince from every aircraft.
    setupRew.oodaPerception = false;
    simRew.stepTo(305);
    for (const ac of simRew.snapshot().aircraft) {
      assert.equal(Object.hasOwn(ac, 'seenFirst'), false, 'toggling oodaPerception OFF deletes seenFirst');
      assert.equal(Object.hasOwn(ac, 'seenLast'), false, 'toggling oodaPerception OFF deletes seenLast');
      assert.equal(Object.hasOwn(ac, 'visSince'), false, 'toggling oodaPerception OFF deletes visSince');
    }

    // Ideal [OFF] attaches zero awareness keys or radio calls.
    const simOff = createSim(makeSetup(structuredClone(BASE_PROFILE.aircraft), {
      pilotProfile: 'ideal',
      flyingDeviations: false,
      oodaPerception: false,
    }), { seed: 55 });
    simOff.stepTo(120);
    assert.equal(simOff.comms().length, 0);
    assert.equal(simOff.radioStats().callCount, 0);
    for (const ac of simOff.snapshot().aircraft) {
      assert.equal(Object.hasOwn(ac, 'seenFirst'), false);
      assert.equal(Object.hasOwn(ac, 'seenLast'), false);
      assert.equal(Object.hasOwn(ac, 'visSince'), false);
    }
  }
});
