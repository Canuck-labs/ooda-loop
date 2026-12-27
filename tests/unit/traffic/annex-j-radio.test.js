// Checks: operational CYMJ CH 3 (310.8 MHz) Annex J radio behavior — proceduresOnly silence, Catch A closed-pattern Tower HITL gate, Tower point-out cueing, 90-degree intent lock + Lap 2 reset, #N-1 sequencing + PFL trafficLoc, 2.2 NM lined-up Initial gate, PFL-inside-HK OHB fly-through, full-stop-only "continue, stop on" + live follow-up clearance, "six green" readback, straight-in move-over between runways for PFL, replay round-trip, and rewind.
// Serves: Traffic Pattern Sim Slice 3a + Live CH 3 Operational Fixes (TR-263, TR-270).
// Expected values: CH 3 310.8 MHz (WFO:S2.401 para 2), WFO AL 6.2 Annex C 2.2 NM Initial (pp. C-1-C-2, SMM 4.17 para 38), Annex J phraseology ("continue, stop on", "six green", pp. J-2-J-9), SMM 4.28 paras 67-68 PFL fly-through & straight-in move-over, and bit-exact rewind (TR-R21).

import test from 'node:test';
import assert from 'node:assert/strict';

import { FT_PER_NM } from '../../../src/core/units.js';
import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, magneticToTrue, runwayFrameFt } from '../../../src/modules/traffic/airfield.js';
import { aggregateCampaign } from '../../../src/modules/traffic/hotspot-aggregate.js';
import { validateAndNormalizeDataset } from '../../../src/modules/traffic/hotspot-worker.js';
import { buildSingleScenarioSpec, buildScenarioSetup, runMonteCarloScenario } from '../../../src/modules/traffic/monte-carlo.js';
import {
  serializeSnapshotForJson,
  hydrateSnapshotFromJson,
  buildReplaySpec,
  applyReplaySnapshotToLive,
} from '../../../src/modules/traffic/hotspot-replay.js';
import {
  CH3_FREQ_MHZ,
  INITIAL_CALL_OUTER_NM,
  computeInitialSequence,
  hasPflInsideHighKey,
  formatZoneEntryExchange,
  formatClosedExchange,
  formatFinalTurn90Exchange,
  formatInitialPflFlyThroughExchange,
  formatInitialGulapFlyThroughExchange,
  formatGulap10DmeExchange,
  formatGulapBreakOffExchange,
  formatGulap5DmeExchange,
  formatPflOrbitExchange,
  formatPflSimulatedExchange,
  formatStraightIn3DmeExchange,
  willStraightInConflictWithPfl,
} from '../../../src/modules/traffic/annex-j-radio.js';

const BASE_PROFILE = BUILT_IN[0].profile;

function makeSetup(aircraft, extra = {}) {
  return {
    name: 'Annex J CH 3 Operational Behavior Test',
    anchor: structuredClone(BASE_PROFILE.anchor),
    routes: structuredClone(BASE_PROFILE.routes),
    aircraft,
    routeOptions: { flyRoundedTurns: true, radiusFromG: true, manualRadiusFt: 1800, trueArcs: true, straightInTurnsForWind: true },
    conflictLimits: { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 },
    stackedLimits: { latFt: 1500, vertFt: 600 },
    windFromDeg: magneticToTrue(289),
    windKt: 12,
    deconflict: true,
    randomize: false,
    annexJRadio: true,
    ...extra,
  };
}

test('Annex J CH 3 radio ops, Catch A closed gate & corridor guard, Tower traffic cueing, 90-deg intent lock + Lap 2 reset, replay round-trip, and rewind', () => {
  assert.equal(CH3_FREQ_MHZ, '310.8');

  // 1. proceduresOnly silence: pilot calls transmit with zero Tower replies or Catch A holds.
  {
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ], { proceduresOnly: true }), { headless: true });
    sim.stepTo(120);
    const comms = sim.comms();
    assert.ok(comms.some((c) => c.role === 'pilot' && c.speaker === 'H1'));
    assert.equal(comms.some((c) => c.role === 'tower'), false, 'proceduresOnly must emit zero Tower transmissions');
  }

  // 2A. Catch A Closed Pattern Gate (Extend -> Cleared Left once Initial breaks):
  {
    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 0, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ]), { headless: true, hotSpotLog: log });

    sim.stepTo(38);
    assert.equal(sim.state().aircraft.find((a) => a.id === 'H2')?.phase, 'initial');
    assert.equal(sim.command('H1', 'closed_pattern'), true);
    sim.stepTo(42);

    assert.ok(sim.radioStats().closedExtends >= 1);
    assert.ok(sim.comms().some((c) => c.kind === 'tower_closed_extend' && c.text.includes('extend')));

    let enteredClosed = false;
    for (let s = 42.5; s <= 75; s += 0.5) {
      sim.stepTo(s);
      if (sim.state().aircraft.find((a) => a.id === 'H1')?.phase === 'closed_pattern') {
        enteredClosed = true;
        break;
      }
    }
    assert.equal(enteredClosed, true, 'H1 must pull closed once H2 breaks off Initial');
    sim.stepTo(sim.t + 4);
    assert.ok(sim.comms().some((c) => c.kind === 'tower_closed_cleared' && c.text.includes('cleared left')));
    assert.equal(sim.radioStats().closedUnables, 0);
    assert.ok(log.getEvents().some((ev) => ev.primaryKind === 'tower_closed_extend' && ev.maxTier === 2));
  }

  // 2B. Catch A Closed Pattern Gate (Unable Rejoin past +1.5 NM when Initial stays occupied):
  {
    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 1, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ]), { headless: true, hotSpotLog: log });

    sim.stepTo(1);
    assert.equal(sim.command('H1', 'closed_pattern'), true);
    let sawCrosswind = false;
    for (let s = 1.5; s <= 65; s += 0.5) {
      sim.stepTo(s);
      const h1 = sim.state().aircraft.find((a) => a.id === 'H1');
      assert.notEqual(h1?.phase, 'closed_pattern', 'Blocked H1 must never pull closed while Initial is occupied');
      if (h1?.phase === 'crosswind' || h1?.phase === 'outer_downwind') {
        sawCrosswind = true;
        break;
      }
    }
    assert.equal(sawCrosswind, true, 'Unable-rejoin H1 must continue crosswind / outer downwind');
    sim.stepTo(sim.t + 4);
    assert.equal(sim.radioStats().closedExtends, 1);
    assert.equal(sim.radioStats().closedUnables, 1);
    assert.ok(sim.comms().some((c) => c.kind === 'tower_closed_unable' && c.text.includes('unable rejoin')));
    assert.ok(log.getEvents().some((ev) => ev.primaryKind === 'tower_closed_unable' && ev.maxTier === 2));
  }

  // 2C. Major 2 Corridor Guard: commanding closed_pattern from outer downwind executes directly without upwind "extend":
  {
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 5, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ]), { headless: true });
    sim.stepTo(1);
    assert.equal(sim.state().aircraft.find((a) => a.id === 'H1')?.phase, 'outer_downwind');
    assert.equal(sim.command('H1', 'closed_pattern'), true);
    assert.equal(sim.state().aircraft.find((a) => a.id === 'H1')?.phase, 'closed_pattern');
    sim.stepTo(5);
    assert.equal(sim.radioStats().closedExtends, 0);
  }

  // 3. Blocker 1 Tower Cab Eyes Traffic Call: real callsign + real location descriptor + giverAc cueing:
  {
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 10, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 11, startsAtSec: 25 },
    ], {
      pilotProfile: 'phase2_solo',
      flyingDeviations: false,
      oodaPerception: true,
      randomize: false,
      pilotSeed: 7,
    }), { headless: true });
    sim.stepTo(32);
    const towerCalls = sim.comms().filter((c) => c.kind === 'tower_traffic_call');
    assert.ok(towerCalls.length >= 1, 'Expected at least one Tower traffic advisory call');
    const snapAircraft = sim.snapshot().aircraft;
    for (const tc of towerCalls) {
      assert.ok(!/undefined/.test(tc.text), `Tower traffic call must not contain undefined: "${tc.text}"`);
      const m = /^([^,]+),\s*traffic\s+([^,]+),/.exec(tc.text);
      assert.ok(m, `Tower traffic call must name giver and partner callsigns: "${tc.text}"`);
      const targetId = m[1].trim();
      const partnerId = m[2].trim();
      assert.notEqual(targetId, partnerId, `Tower call must distinguish receiver and traffic: "${tc.text}"`);
      const targetAc = snapAircraft.find((a) => a.id === targetId);
      assert.ok(targetAc, `Receiver aircraft ${targetId} must exist in snapshot`);
      assert.ok(Number.isFinite(targetAc.seenFirst?.[partnerId]), `Tower traffic call must stamp seenFirst[${partnerId}] on ${targetId}`);
      assert.ok(Number.isFinite(targetAc.seenLast?.[partnerId]), `Tower traffic call must stamp seenLast[${partnerId}] on ${targetId}`);
      assert.ok(targetAc.seenLast[partnerId] >= targetAc.seenFirst[partnerId], `seenLast[${partnerId}] must be >= seenFirst[${partnerId}]`);
    }
  }

  // 4. 90-deg Intent Lock + Major 1 Lap 2 Reset after low_approach + Bit-Exact Rewind + Ideal [OFF]:
  {
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
      { id: 'G1', type: 'CT-102B', routeId: 'ENT2', startIndex: 0, startsAtSec: 0 },
    ], {
      pilotProfile: 'ideal',
      oodaPerception: false,
      randomize: true,
      randomizeSharePct: 100,
    }), { headless: false });

    const intentByIdAtPerch = new Map();
    let sawUnlockedAfterLowApproach = false;
    let midSnapAt60 = null;
    for (let s = 0.5; s <= 180; s += 0.5) {
      sim.stepTo(s);
      for (const c of sim.comms()) {
        if ((c.kind === 'pilot_perch' || c.kind === 'pilot_final') && !intentByIdAtPerch.has(`${c.speaker}@${c.t}`)) {
          const ac = sim.snapshot().aircraft.find((a) => a.id === c.speaker);
          if (c.text.includes('stop left')) intentByIdAtPerch.set(`${c.speaker}@${c.t}`, { id: c.speaker, callIntent: 'full_stop', low: false, acIntent: ac?.intent, acLow: Boolean(ac?.random?.lowApproach), locked: Boolean(ac?.landing?.intentLocked) });
          else if (c.text.includes('go left')) intentByIdAtPerch.set(`${c.speaker}@${c.t}`, { id: c.speaker, callIntent: 'touch_and_go', low: false, acIntent: ac?.intent, acLow: Boolean(ac?.random?.lowApproach), locked: Boolean(ac?.landing?.intentLocked) });
          else if (c.text.includes('low approach')) intentByIdAtPerch.set(`${c.speaker}@${c.t}`, { id: c.speaker, callIntent: 'touch_and_go', low: true, acIntent: ac?.intent, acLow: Boolean(ac?.random?.lowApproach), locked: Boolean(ac?.landing?.intentLocked) });
        }
      }
      const h1Snap = sim.snapshot().aircraft.find((a) => a.id === 'H1');
      if (h1Snap && h1Snap.flown?.route?.id === 'LOW_APPROACH_FLOWN' && !h1Snap.landing?.intentLocked && h1Snap.random?.final === false) {
        sawUnlockedAfterLowApproach = true;
      }
      if (Math.abs(sim.t - 60) < 0.026) midSnapAt60 = sim.snapshot();
    }
    assert.ok(intentByIdAtPerch.size >= 1, 'Expected at least one 90-deg / 3 DME gear call');
    for (const entry of intentByIdAtPerch.values()) {
      assert.equal(entry.acIntent, entry.callIntent, `Intent at call time must match spoken gear phrase for ${entry.id}`);
      assert.equal(entry.locked, true, `90-deg / 3 DME intent must lock for ${entry.id}`);
      if (entry.low) assert.equal(entry.acLow, true);
    }
    if (intentByIdAtPerch.has([...intentByIdAtPerch.keys()].find((k) => intentByIdAtPerch.get(k).id === 'H1' && intentByIdAtPerch.get(k).low))) {
      assert.equal(sawUnlockedAfterLowApproach, true, 'Low approach must clear intentLocked & random.final for Lap 2');
    }

    // Rewind parity via seek(60) -> stepTo(180):
    const endComms = sim.comms();
    const endRadio = sim.radioStats();
    const endAc = sim.state().aircraft.map((a) => ({ id: a.id, x: a.x, y: a.y, alt: a.alt }));
    sim.seek(60);
    sim.stepTo(180);
    assert.deepEqual(sim.comms(), endComms);
    assert.deepEqual(sim.radioStats(), endRadio);
    assert.deepEqual(sim.state().aircraft.map((a) => ({ id: a.id, x: a.x, y: a.y, alt: a.alt })), endAc);

    // JSON replay sanitization & cluster annexJRadio preservation round-trip:
    const rawJson = serializeSnapshotForJson({ ...midSnapAt60, annexJRadio: true });
    const hydrated = hydrateSnapshotFromJson(rawJson);
    assert.equal(hydrated.annexJRadio, true);
    if (midSnapAt60.radioState) assert.ok(hydrated.radioState);
    const badJson = structuredClone(rawJson);
    badJson.radioState = {
      radio: { busyUntilT: 0, txId: null, txRole: null, txText: null, busySec: 0, callCount: 0, steppedOnCount: 0, towerLastT: -1 },
      towerPairLastT: {},
      commsLog: [],
      radioQueue: [{ queuedAtT: NaN, txSec: 1, gapAfterSec: 0.4, priority: 1, role: 'tower', speaker: 'TOWER', kind: 'x', text: 'bad', seqGroup: 1 }],
    };
    assert.equal(hydrateSnapshotFromJson(badJson).radioState, undefined, 'Malformed radioQueue entry must be dropped safely');

    const mcSpec = buildSingleScenarioSpec({ harvards: 6, grobs: 3, durationSec: 180, warmupSec: 0, annexJRadio: true, seed: 42 });
    assert.equal(mcSpec.annexJRadio, true);
    const mcRes = runMonteCarloScenario(mcSpec);
    const ds = aggregateCampaign([mcRes], { designLabel: 'test', preset: 'single' });
    assert.equal(ds.scenarios[0].annexJRadio, true);
    const normDs = validateAndNormalizeDataset(ds, 'test.hotspot.json');
    assert.equal(normDs.scenarios[0].annexJRadio, true, 'hotspot-worker must preserve annexJRadio on normalized scenarios');
    const replayMeta = buildReplaySpec({ t: 60, tTriggerSec: 60, idA: 'H1', idB: 'G1', scenario: normDs.scenarios[0] });
    assert.equal(replayMeta.spec.annexJRadio, true);
    const replaySetup = buildScenarioSetup(replayMeta.spec);
    assert.equal(replaySetup.annexJRadio, true);
    const liveSetup = { routes: structuredClone(BASE_PROFILE.routes), anchor: structuredClone(BASE_PROFILE.anchor), aircraft: [] };
    applyReplaySnapshotToLive({ sim, setup: liveSetup, clock: { pause() {} }, replaySetup, snapshot: midSnapAt60, eventMeta: replayMeta });
    assert.equal(liveSetup.annexJRadio, true, 'applyReplaySnapshotToLive must preserve annexJRadio');

    // Ideal [OFF] zero-delta parity:
    const offSim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ], { annexJRadio: false, oodaPerception: false, pilotProfile: 'ideal' }), { headless: true });
    offSim.stepTo(40);
    assert.equal(offSim.comms().length, 0);
    assert.equal(offSim.snapshot().aircraft[0].radio, undefined);
  }

  // 5. TR-270 Fix 1 — Tower sequencing calls out #N-1 directly ahead of caller (plus active PFL past High Key):
  {
    const len = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
    const ux = (DEPARTURE_END_29L.x - THRESHOLD_29L.x) / len;
    const uy = (DEPARTURE_END_29L.y - THRESHOLD_29L.y) / len;
    const pt = (alongFt, acrossFt = 0) => ({
      x: THRESHOLD_29L.x + ux * alongFt + uy * acrossFt,
      y: THRESHOLD_29L.y + uy * alongFt - ux * acrossFt,
    });

    const h1Final = { id: 'H1', active: true, phase: 'final', ...pt(-2000), headingDeg: 298 };
    const h2Downwind = { id: 'H2', active: true, phase: 'downwind', ...pt(-1000, 12000), headingDeg: 118 };
    const h3Break = { id: 'H3', active: true, phase: 'break', ...pt(1500, 1000), headingDeg: 208 };
    const h4Initial = { id: 'H4', active: true, phase: 'initial', ...pt(-4000, 0), headingDeg: 298 };
    const h5Caller = { id: 'H5', active: true, phase: 'initial', ...pt(-12000, 0), headingDeg: 298 };
    const seq1 = computeInitialSequence([h1Final, h2Downwind, h3Break, h4Initial, h5Caller], h5Caller, 10);
    assert.equal(seq1.sequence, 5);
    assert.equal(seq1.trafficLoc, 'traffic on initial', 'Must call #4 ahead on initial, NOT #1 on final');

    const seq2 = computeInitialSequence([h1Final, h2Downwind, h3Break, h5Caller], h5Caller, 10);
    assert.equal(seq2.sequence, 4);
    assert.equal(seq2.trafficLoc, 'traffic in the break', 'Must call #3 in the break directly ahead of caller');

    const pflLk = { id: 'P1', active: true, engineFailed: true, tag: 'low_key', phase: 'pfl', alt: 3700, ...pt(0, 6076), headingDeg: 118 };
    const h6Solo = { id: 'H6', active: true, phase: 'initial', ...pt(-12000, 0), headingDeg: 298 };
    const seqPfl = computeInitialSequence([h1Final, pflLk, h6Solo], h6Solo, 10);
    assert.equal(seqPfl.sequence, 3);
    assert.equal(seqPfl.trafficLoc, 'traffic on PFL', 'Active PFL at Low Key must be counted & called out as #N-1 traffic on PFL');
  }

  // 6. TR-270 Fix 2 — Initial call waits until published 2.2 NM from RWY 29L threshold & lined up (no 2.69 NM mid-bank call):
  {
    assert.equal(INITIAL_CALL_OUTER_NM, 2.2);
    const len = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
    const ux = (DEPARTURE_END_29L.x - THRESHOLD_29L.x) / len;
    const uy = (DEPARTURE_END_29L.y - THRESHOLD_29L.y) / len;
    const sim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 7, startsAtSec: 0 },
    ]), { headless: true, seed: 11 });

    let initCallAlongFt = null;
    for (let s = 0.5; s <= 45; s += 0.5) {
      sim.stepTo(s);
      const initMsg = sim.comms().find((c) => c.kind === 'pilot_initial' && c.speaker === 'H1');
      if (initMsg) {
        const h1 = sim.state().aircraft.find((a) => a.id === 'H1');
        initCallAlongFt = runwayFrameFt(h1.x, h1.y, THRESHOLD_29L, ux, uy).alongFt;
        break;
      }
    }
    assert.ok(Number.isFinite(initCallAlongFt), 'H1 must transmit pilot_initial after rolling out onto Initial');
    assert.ok(initCallAlongFt >= -2.2 * FT_PER_NM - 300, `Initial call must wait until <= 2.2 NM from threshold (got ${(-initCallAlongFt / FT_PER_NM).toFixed(2)} NM)`);
  }

  // 7. TR-270 Fix 3 — PFL inside High Key -> Tower directs incoming OHB aircraft (solo & coupled ohb_stream) "fly through for PFL traffic":
  {
    const exPflFt = formatInitialPflFlyThroughExchange({ id: 'H2', fullStop: false, proceduresOnly: false });
    assert.deepEqual(exPflFt.parts.map((p) => p.text), [
      'H2, initial left',
      'H2, fly through for PFL traffic',
      'H2, flying through',
    ]);
    assert.equal(hasPflInsideHighKey([{ id: 'P1', active: true, engineFailed: true, tag: 'high_key', x: THRESHOLD_29L.x, y: THRESHOLD_29L.y, alt: 5000 }], 'H2', 10).active, true);

    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(makeSetup([
      { id: 'P1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ]), { headless: true, seed: 23, hotSpotLog: log });
    sim.stepTo(1);
    sim.command('P1', 'climb_high_key');
    while (sim.t < 90 && !sim.snapshot().aircraft.find((a) => a.id === 'P1')?.engineFailed) {
      sim.stepTo(sim.t + 1);
    }
    assert.equal(sim.snapshot().aircraft.find((a) => a.id === 'P1')?.engineFailed, true, 'P1 must reach High Key');
    sim.spawn({ id: 'H2', type: 'CT-156', routeId: 'PAT1', startPoint: 9 });
    let sawFlyThroughCall = false;
    let sawFlyThroughMove = false;
    const endT = sim.t + 60;
    while (sim.t < endT) {
      sim.stepTo(sim.t + 0.5);
      const comms = sim.comms();
      if (comms.some((c) => c.kind === 'tower_fly_through' && c.text === 'H2, fly through for PFL traffic')) {
        sawFlyThroughCall = true;
      }
      const h2 = sim.snapshot().aircraft.find((a) => a.id === 'H2');
      if (h2?.flown?.route?.id === 'FLY_THROUGH_FLOWN') sawFlyThroughMove = true;
      if (sawFlyThroughCall && sawFlyThroughMove) break;
    }
    sim.stepTo(sim.t + 6);
    assert.equal(sawFlyThroughCall, true, 'Tower must transmit "H2, fly through for PFL traffic" when PFL is inside High Key');
    assert.equal(sawFlyThroughMove, true, 'H2 must execute FLY_THROUGH_FLOWN');
    assert.ok(sim.comms().some((c) => c.kind === 'pilot_fly_through_readback' && c.text === 'H2, flying through'));
    assert.ok(log.getEvents().some((ev) => ev.primaryKind === 'tower_fly_through' && ev.cause === 'pfl_inside_high_key' && ev.maxTier === 2));

    // Coupled 2-ship ohb_stream stays coupled while flying through for PFL traffic:
    const fSim = createSim(makeSetup([
      { id: 'P1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ]), { headless: true, seed: 29 });
    fSim.stepTo(1);
    fSim.command('P1', 'climb_high_key');
    while (fSim.t < 90 && !fSim.snapshot().aircraft.find((a) => a.id === 'P1')?.engineFailed) {
      fSim.stepTo(fSim.t + 1);
    }
    const pair = fSim.spawnTwoShip({ mode: 'ohb_stream', milesBack: 0.5 });
    let sawPairFlyThrough = false;
    let stayedCoupledDuringFlyThrough = false;
    const fEndT = fSim.t + 60;
    while (fSim.t < fEndT) {
      fSim.stepTo(fSim.t + 0.5);
      if (fSim.comms().some((c) => c.kind === 'tower_fly_through' && c.text.includes('fly through for PFL traffic'))) {
        sawPairFlyThrough = true;
      }
      const snapLead = fSim.snapshot().aircraft.find((a) => a.id === pair.leadId);
      const snapWing = fSim.snapshot().aircraft.find((a) => a.id === pair.wingId);
      if (snapLead?.flown?.route?.id === 'FLY_THROUGH_FLOWN' && snapWing?.formation?.coupled) {
        stayedCoupledDuringFlyThrough = true;
      }
      assert.equal(fSim.state().tally.collisions, 0);
    }
    assert.equal(sawPairFlyThrough, true, 'Coupled ohb_stream flight must be directed to fly through for PFL inside High Key');
    assert.equal(stayedCoupledDuringFlyThrough, true, 'ohb_stream #2 must remain cleanly coupled during fly-through');
  }

  // 8. TR-270 Fix 4 — "continue, stop on" ONLY for full-stop rolling/taxiing off 29L (NOT T&G ahead!), live follow-up clearance (vhfClearanceQueue: false), & "six green" readback:
  {
    const exSix = formatStraightIn3DmeExchange({ id: 'H1 flight', intent: 'full_stop', gearPhrase: 'six green', windFromMagDeg: 289, windKt: 12 });
    assert.equal(exSix.parts[2].text, 'H1 flight, six green', 'si_wing_landing readback must say "six green"');

    // 8A. Touch-and-go ahead on 29L NEVER triggers "continue, stop on" or "continue, traffic on runway":
    const tgSim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 12, intent: 'touch_and_go', startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 11, intent: 'touch_and_go', startsAtSec: 12 },
    ], { vhfClearanceQueue: false }), { headless: true, seed: 33 });
    tgSim.stepTo(90);
    const h2TgMsgs = tgSim.comms().filter((c) => c.text.startsWith('H2,'));
    assert.equal(h2TgMsgs.some((c) => c.text.includes('continue')), false, 'Touch-and-go ahead on 29L must NEVER cause "continue"');
    assert.ok(h2TgMsgs.some((c) => c.kind === 'tower_landing_clearance' && c.text.includes('go left, check gear')));

    // 8B. Full-stop rolling/taxiing off 29L (taxiS < clearS) triggers "continue with the gear, stop on" (SMM 4.28 para 77), then live follow-up clearance once clear (vhfClearanceQueue: false!):
    const fsSim = createSim(makeSetup([
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 12, intent: 'full_stop', startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 11, intent: 'touch_and_go', startsAtSec: 55 },
    ], { vhfClearanceQueue: false }), { headless: true, seed: 35 });
    fsSim.stepTo(135);
    const h2FsComms = fsSim.comms().filter((c) => c.text.startsWith('H2,'));
    assert.ok(h2FsComms.some((c) => c.kind === 'tower_landing_clearance' && c.text === 'H2, continue with the gear, stop on'), `Expected "H2, continue with the gear, stop on" (got: ${h2FsComms.map((c) => c.text).join(' | ')})`);
    assert.ok(h2FsComms.some((c) => c.kind === 'pilot_landing_readback' && c.text === 'H2, continuing three green'));
    assert.ok(h2FsComms.some((c) => c.kind === 'tower_landing_clearance' && c.text.includes('go left, check gear')), 'Live UI (vhfClearanceQueue: false) must issue follow-up clearance once full-stop clears 29L');

    // 8C. Ground departure rolling on 29L triggers "continue with the gear, traffic on runway", then follow-up clearance on liftoff:
    const depSim = createSim(makeSetup([], { vhfClearanceQueue: false }), { headless: true, seed: 37 });
    depSim.spawnAtAlpha({ type: 'CT-156', id: 'D1' });
    depSim.stepTo(6); // D1 has entered line_up / 29L (10+ s line-up + ~18 s takeoff roll ahead)
    depSim.spawn({ id: 'H2', type: 'CT-156', routeId: 'PAT1', startPoint: 12 });
    depSim.stepTo(60);
    const h2DepComms = depSim.comms().filter((c) => c.text.startsWith('H2,'));
    assert.ok(h2DepComms.some((c) => c.kind === 'tower_landing_clearance' && c.text === 'H2, continue with the gear, traffic on runway'), `Expected "continue with the gear, traffic on runway" for Alpha takeoff on 29L (got: ${h2DepComms.map((c) => c.text).join(' | ')})`);
    assert.ok(h2DepComms.some((c) => c.kind === 'tower_landing_clearance' && c.text.includes('go left, check gear')), 'Follow-up clearance must fire after Alpha departure lifts off 29L');

    // 8D. Live si_wing_landing reads back verbatim "<id> flight, six green":
    const wingSim = createSim(makeSetup([], { vhfClearanceQueue: false }), { headless: true, seed: 39 });
    const wPair = wingSim.spawnTwoShip({ mode: 'si_wing_landing', milesBack: 3.5 });
    wingSim.stepTo(80);
    assert.ok(wingSim.comms().some((c) => c.kind === 'pilot_landing_readback' && c.text === `${wPair.leadId} flight, six green`), 'si_wing_landing must read back "six green"');
  }

  // 9. TR-270 Fix 5 — Conflicting straight-in vs active PFL inside High Key moves over between runways ("PFL traffic"):
  {
    const exMo = formatStraightIn3DmeExchange({ id: 'S1', lowApproach: true, clearance: 'move_over', trafficReason: 'PFL traffic', windFromMagDeg: 289, windKt: 12 });
    assert.ok(exMo.parts[1].text.includes('cleared low approach between the runways RWY 29L, move over now, check gear,') && exMo.parts[1].text.endsWith(', PFL traffic'));

    const len = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
    const ux = (DEPARTURE_END_29L.x - THRESHOLD_29L.x) / len;
    const uy = (DEPARTURE_END_29L.y - THRESHOLD_29L.y) / len;
    assert.equal(willStraightInConflictWithPfl(
      { x: THRESHOLD_29L.x - ux * 15000, y: THRESHOLD_29L.y - uy * 15000, gsKt: 120 },
      { alt: 3700, climbFtps: -25 },
    ), true);

    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(makeSetup([
      { id: 'P1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ]), { headless: true, seed: 41, hotSpotLog: log });
    sim.stepTo(1);
    sim.command('P1', 'climb_high_key');
    while (sim.t < 90 && !sim.snapshot().aircraft.find((a) => a.id === 'P1')?.engineFailed) {
      sim.stepTo(sim.t + 1);
    }
    sim.spawn({ id: 'S1', type: 'CT-156', routeId: 'ENT2', startPoint: 3 });
    let sawMoveOverRadio = false;
    let sawMovedBetweenRunways = false;
    const sEndT = sim.t + 90;
    while (sim.t < sEndT) {
      sim.stepTo(sim.t + 0.5);
      if (sim.comms().some((c) => c.kind === 'tower_landing_clearance' && c.text.includes('cleared low approach between the runways RWY 29L, move over now') && c.text.includes('PFL traffic'))) {
        sawMoveOverRadio = true;
      }
      const s1 = sim.snapshot().aircraft.find((a) => a.id === 'S1');
      if (s1?.flown?.route?.id === 'MOVE_OVER_FLOWN') {
        const f = runwayFrameFt(s1.x, s1.y, THRESHOLD_29L, ux, uy);
        if (f.acrossFt > 500) sawMovedBetweenRunways = true;
      }
      assert.equal(sim.state().tally.collisions, 0);
      if (sawMoveOverRadio && sawMovedBetweenRunways) break;
    }
    assert.equal(sawMoveOverRadio, true, 'Straight-in conflicting with PFL inside High Key must receive move-over between runways PFL traffic call');
    assert.equal(sawMovedBetweenRunways, true, 'Straight-in must physically move over right between 29L & 29R (> 500 ft acrossFt)');
    assert.ok(log.getEvents().some((ev) => ev.primaryKind === 'tower_move_over' && ev.cause === 'pfl_straight_in' && ev.maxTier === 2));
  }

  // 10. TR-271 WFO/SMM Orders Audit — Formation R/T, 10 NM GULAP 10/7/5 DME + break-off, planned low approach (no fake "stop on"), & simultaneous simulated-PFL denial:
  {
    const exZone2 = formatZoneEntryExchange({ id: 'H1 flight', distNm: 10, quad: 'south', formationCount: 2 });
    assert.ok(exZone2.parts[0].text.includes('formation of two'), `Expected "formation of two": ${exZone2.parts[0].text}`);

    const exClosedSeq = formatClosedExchange({ id: 'H1 flight', decision: 'cleared', inSequence: true });
    assert.equal(exClosedSeq.parts[0].text, 'H1 flight, closed left in sequence');

    const exFlight90 = formatFinalTurn90Exchange({
      id: 'H1 flight',
      intent: 'touch_and_go',
      leadReadbackId: 'H1',
      wingReadbackId: 'H2',
      windFromMagDeg: 289,
      windKt: 12,
    });
    assert.deepEqual(exFlight90.parts.slice(2).map((p) => p.text), ['H1, three green', 'H2, three green']);

    const exPlannedLow = formatStraightIn3DmeExchange({
      id: 'H1 flight',
      lowApproach: true,
      clearance: 'planned_low_approach',
      gearPhrase: 'six green',
      windFromMagDeg: 289,
      windKt: 25,
    });
    assert.equal(exPlannedLow.parts[1].text.includes('stop on'), false, 'Planned/xwind low approach must NOT emit fake "stop on"');
    assert.equal(exPlannedLow.parts[2].text, 'H1 flight, six green, low approach');

    const exG10 = formatGulap10DmeExchange({ id: 'H1 flight', closed: true, distNm: 10 });
    assert.equal(exG10.parts[0].text, 'Tower, H1 flight, formation of two, 10 miles, GULAP closed');
    assert.equal(exG10.parts[1].text, 'H1 flight, call 5 miles RWY 29L, altimeter 2992');
    const exG5 = formatGulap5DmeExchange({ id: 'H1 flight', closed: true, windFromMagDeg: 289, windKt: 12 });
    assert.equal(exG5.parts[0].text, 'H1 flight, 5 miles, GULAP closed');
    assert.ok(exG5.parts[1].text.startsWith('H1 flight, cleared GULAP closed RWY 29L,'));
    assert.equal(formatGulapBreakOffExchange({ id: 'H1 flight' }).parts[0].text, 'H1 flight, break off GULAP for PFL traffic, proceed overhead break RWY 29L');
    assert.equal(formatInitialGulapFlyThroughExchange({ id: 'H3' }).parts[1].text, 'H3, fly through for GULAP traffic');
    assert.equal(formatPflOrbitExchange({ id: 'P1' }).parts[0].text, 'P1, orbiting high key');
    assert.equal(formatPflSimulatedExchange({ id: 'H2', radialDeg: 180, toLowKey: true, denied: false }).parts[0].text, 'H2, simulated from the 180, direct low key');
    assert.equal(formatPflSimulatedExchange({ id: 'H2', radialDeg: 180, denied: true }).parts[1].text, 'H2, negative, PFL traffic');

    // Simultaneous simulated-PFL denial (practice: true refused; real Fail Engine still executes!):
    const pflGateSim = createSim(makeSetup([
      { id: 'P1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 5, startsAtSec: 0 },
    ]), { headless: true, seed: 47 });
    pflGateSim.stepTo(1);
    pflGateSim.command('P1', 'climb_high_key');
    while (pflGateSim.t < 90 && !pflGateSim.snapshot().aircraft.find((a) => a.id === 'P1')?.engineFailed) {
      pflGateSim.stepTo(pflGateSim.t + 1);
    }
    assert.equal(pflGateSim.command('H2', 'pfl_current', { practice: true }), false, 'Practice simulated PFL must be refused when another PFL is inside High Key');
    pflGateSim.stepTo(pflGateSim.t + 6);
    assert.ok(pflGateSim.comms().some((c) => c.kind === 'tower_pfl_denied' && c.text === 'H2, negative, PFL traffic'));
    assert.equal(pflGateSim.command('H2', 'pfl_current'), true, 'Real "Fail engine" emergency must ALWAYS execute');

    // Live 10->7 DME GULAP break-off to coupled ohb_stream when PFL is inside High Key:
    const gBoSim = createSim(makeSetup([
      { id: 'P1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 },
    ]), { headless: true, seed: 53 });
    gBoSim.stepTo(1);
    gBoSim.command('P1', 'climb_high_key');
    while (gBoSim.t < 90 && !gBoSim.snapshot().aircraft.find((a) => a.id === 'P1')?.engineFailed) {
      gBoSim.stepTo(gBoSim.t + 1);
    }
    const gPair = gBoSim.spawnTwoShip({ mode: 'gulap', milesBack: 9.5 });
    gBoSim.stepTo(gBoSim.t + 10);
    const gLead = gBoSim.snapshot().aircraft.find((a) => a.id === gPair.leadId);
    const gWing = gBoSim.snapshot().aircraft.find((a) => a.id === gPair.wingId);
    assert.equal(gLead?.formation?.gulapBrokeOff, true, '10->7 DME GULAP must break off for active PFL inside High Key');
    assert.equal(gLead?.formation?.mode, 'ohb_stream', 'Broken-off GULAP transitions to ohb_stream');
    assert.equal(gWing?.formation?.coupled, true, 'Broken-off GULAP stays coupled into ENT1 OHB');
    assert.ok(gBoSim.comms().some((c) => c.kind === 'tower_gulap_breakoff' && c.text.includes('break off GULAP for PFL traffic')));
  }
});
