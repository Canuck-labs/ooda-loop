// Checks: Tower offset-rejoin holds (TR-234 / TR-237) ignore diverging Astra Grobs near crosswind, never block
//   CT-156 or CT-102B crosswind turns, and clear the hold-offset badge once past the hold; and root-cause pre-baked
//   Hot-Spot Replays (TR-237) start 60-120 s before CPA, reproduce the encounter CPA in a live interactive sim with
//   exact 10 s turnover spawns across Play and CPA -15s rewind/re-play, and reject untrusted prototype-pollution keys.
// Serves: TR-234, TR-237, ALL-R17.
// Expected values: the owner's 3 Dec 2026 rulings (image.png offset-hold bug, image_2.png root-cause 60-120 s replay
//   window with CPA -15s bookmark, and the rule book untrusted-file safety) with generous separation and pattern bounds.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { createClock } from '../../../src/modules/traffic/clock.js';
import { THRESHOLD_29L, DEPARTURE_END_29L } from '../../../src/modules/traffic/airfield.js';
import { legOffsetsFt } from '../../../src/core/geo.js';
import { runMonteCarloScenario, buildScenarioSetup } from '../../../src/modules/traffic/monte-carlo.js';
import { aggregateCampaign } from '../../../src/modules/traffic/hotspot-aggregate.js';
import {
  validateAndNormalizeDataset,
  bakeReplaySnapshotsForDataset,
  createWorkerState,
  handleWorkerMessage,
} from '../../../src/modules/traffic/hotspot-worker.js';
import {
  computeReplayWindow,
  replaySnapshotKey,
  buildReplaySpec,
  hydrateSnapshotFromJson,
  applyReplaySnapshotToLive,
  createReplayActionApplier,
} from '../../../src/modules/traffic/hotspot-replay.js';

const MOOSE_JAW = BUILT_IN[0].profile;

test('Tower offset-rejoin ignores diverging Grobs, never blocks crosswind, and root-cause pre-baked replays reproduce CPA cleanly', async () => {
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);

  // 1a. Diverging CT-102B climbing out ahead toward Astra crosswind (~2,800 ft) must NOT hold a CT-156 offset.
  {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setup.aircraft = [
      { id: 'G3', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 0, startsAtSec: 24 },
      { id: 'A6', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: 20 },
    ];
    const sim = createSim(setup, { seed: 101, headless: true });
    let bogusHoldTag = null;
    let g3SawHighClimb = false;
    let a6Crosswind = false;
    for (let sec = 1; sec <= 170; sec++) {
      sim.stepTo(sec);
      if (sec === 30) sim.command('A6', 'move_over');
      const st = sim.state();
      const a6 = st.aircraft.find((ac) => ac.id === 'A6');
      const g3 = st.aircraft.find((ac) => ac.id === 'G3');
      if (a6 && g3) {
        const a6Off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a6);
        const g3Off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, g3);
        if (a6Off.alongFt >= rwyLen - 2000 && a6Off.alongFt <= rwyLen + 200 && g3Off.alongFt > rwyLen && g3.alt >= 2600) {
          g3SawHighClimb = true;
        }
        if (typeof a6.deconflict === 'string' && a6.deconflict.includes('hold offset') && a6.deconflict.includes('G3')) {
          bogusHoldTag = a6.deconflict;
        }
        if (a6.phase === 'crosswind' || a6.phase === 'outer_downwind') a6Crosswind = true;
      }
    }
    assert.equal(g3SawHighClimb, true, 'setup check: G3 should be climbing out past departure end while A6 passes departure end');
    assert.equal(bogusHoldTag, null, `offset CT-156 must not be held for diverging G3 (got ${bogusHoldTag})`);
    assert.equal(a6Crosswind, true, 'offset CT-156 should turn crosswind normally');
  }

  // 1b. Genuine immediate departure-corridor conflict holds offset briefly, NEVER blocks crosswind, and clears badge
  //     for both CT-156 and CT-102B.
  for (const [type, routeId, startIndex, a1Start, maxCrosswindAlongFt] of [
    ['CT-156', 'PAT1', 12, 25, 32000],
    ['CT-102B', 'PAT_ASTRA', 4, 45, 25000],
  ]) {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setup.aircraft = [
      { id: 'A1', type: 'CT-156', routeId: 'PAT1', startIndex: 0, startsAtSec: a1Start },
      { id: 'A6', type, routeId, startIndex, startsAtSec: 0 },
    ];
    const sim = createSim(setup, { seed: 102, headless: true });
    let holdTriggered = false;
    let holdCleared = false;
    let crosswindAlongFt = null;
    for (let sec = 1; sec <= 170; sec++) {
      sim.stepTo(sec);
      if (sec === 6) sim.command('A6', 'move_over');
      const a6 = sim.state().aircraft.find((ac) => ac.id === 'A6');
      const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a6);
      const holding = typeof a6.deconflict === 'string' && a6.deconflict.includes('hold offset');
      if (holding) holdTriggered = true;
      if (holdTriggered && !holding) holdCleared = true;
      if (crosswindAlongFt === null && (a6.phase === 'crosswind' || a6.phase === 'outer_downwind')) {
        crosswindAlongFt = off.alongFt;
        assert.equal(holding, false, `${type} hold-offset badge must be cleared on ${a6.phase}`);
      }
    }
    assert.equal(holdTriggered, true, `${type} should trigger genuine Tower offset hold alongside centerline departure`);
    assert.equal(holdCleared, true, `${type} hold-offset badge should clear once past the hold`);
    assert.ok(
      crosswindAlongFt !== null && crosswindAlongFt <= maxCrosswindAlongFt,
      `${type} offset hold must never block crosswind turn (turned at alongFt=${Math.round(crosswindAlongFt ?? -1)})`,
    );
  }

  // 2. Root-cause pre-baked Replay (60-120 s lead-in) -> JSON -> Worker -> Live interactive sim + 10 s turnover
  //    applier + CPA -15s backward seek/re-play + prototype-pollution rejection.
  const spec = {
    scenarioId: 'test_root_replay_8h8g_s4205',
    seed: 4205,
    track: 'study_tower_on',
    regime: 'mixed_si_closed',
    harvards: 8,
    grobs: 8,
    windBucket: 'hw_10',
    windFromMagDeg: 289,
    windFromDeg: 298,
    windKt: 10,
    warmupSec: 120,
    durationSec: 300,
    deconflict: true,
    proceduresOnly: false,
    towerFlyThroughStackedBreak: true,
    lowWingBlindSpot: true,
    climbOutRuleBankAway: false,
  };
  const runResult = runMonteCarloScenario(spec);
  const agg = aggregateCampaign([runResult], { designLabel: 'Root Replay Test' });
  const targetEv = agg.events.find((e) => e.idA && e.idB && Number.isFinite(e.cpaT ?? e.cpa?.t) && (e.cpaT ?? e.cpa?.t) >= 200);
  assert.ok(targetEv, 'deterministic 8H x 8G scenario should log a pair encounter with CPA');
  const loggedLat = targetEv.latFt ?? targetEv.minLatFt ?? targetEv.cpa?.latFt;
  const loggedVert = targetEv.vertFt ?? targetEv.minVertFt ?? targetEv.cpa?.vertFt;

  const win = computeReplayWindow(targetEv);
  const leadBeforeCpa = win.tCpaSec - win.stopAtSec;
  assert.ok(leadBeforeCpa >= 60 && leadBeforeCpa <= 120, `root-cause replay lead should be 60-120 s before CPA (got ${leadBeforeCpa} s)`);
  assert.equal(win.cpaJumpSec, Math.max(win.stopAtSec, Math.round((win.tCpaSec - 15) * 20) / 20), 'CPA -15s jump bookmark should sit 15 s prior to CPA');

  // Bake snapshots into the dataset (including this target encounter), then round-trip through JSON & Worker Shelf.
  const baked = bakeReplaySnapshotsForDataset({
    ...agg,
    clusters: { test: [{ replayExamples: [{ ...targetEv, scenarioId: spec.scenarioId, sIdx: 0 }] }] },
  }, { maxSnapshots: 8, includeCollisions: true, includeTopN: true });
  const key = replaySnapshotKey(targetEv, agg.scenarios[0]);
  assert.ok(baked[key], `bakeReplaySnapshotsForDataset should capture pre-baked snapshot for ${key}`);
  assert.equal(baked[key].verification?.status, 'verified', 'baked snapshot CPA verification should match headless run');

  const serializedJson = JSON.stringify({ ...agg, replaySnapshots: baked });
  const buf = new TextEncoder().encode(serializedJson).buffer;
  const ws = createWorkerState();
  const loadRes = await handleWorkerMessage(ws, { cmd: 'loadToShelf', buffer: buf, fileName: 'root-replay-test.hotspot.json' });
  assert.equal(loadRes.ok, true, `worker should load dataset with embedded replaySnapshots (got ${loadRes.error ?? 'ok'})`);
  assert.ok(loadRes.meta.bakedSnapshotCount >= 1, 'worker metadata should report bakedSnapshotCount >= 1');

  const snapRes = await handleWorkerMessage(ws, { cmd: 'getReplaySnapshot', key });
  assert.equal(snapRes.ok, true);
  assert.ok(snapRes.entry?.snapshot, 'getReplaySnapshot should return embedded snapshot for instant replay');

  // Hydrate into a live interactive sim (headless: false) and drive with createReplayActionApplier.
  const hydrated = hydrateSnapshotFromJson(snapRes.entry.snapshot);
  const specInfo = buildReplaySpec(targetEv, agg.scenarios[0], loadRes.meta.designs ?? null);
  const replaySetup = buildScenarioSetup(specInfo.spec);
  const liveSetup = structuredClone(replaySetup);
  const liveSim = createSim(liveSetup, { seed: specInfo.spec.seed, headless: false });
  const liveClock = createClock({ sim: liveSim });
  applyReplaySnapshotToLive({
    sim: liveSim,
    setup: liveSetup,
    clock: liveClock,
    replaySetup,
    snapshot: hydrated,
    eventMeta: specInfo,
  });
  const applier = createReplayActionApplier(liveSim, snapRes.entry.replayActions, hydrated);

  const measureNearCpa = () => {
    let min3d = Infinity, bestLat = null, bestVert = null;
    const fromT = Math.max(liveSim.t, win.tCpaSec - 1);
    if (fromT > liveSim.t) applier.stepTo(fromT);
    for (let tSample = fromT; tSample <= win.tCpaSec + 1 + 1e-6; tSample += 0.05) {
      applier.stepTo(tSample);
      const st = liveSim.state();
      const ids = st.aircraft.map((ac) => ac.id);
      assert.equal(new Set(ids).size, ids.length, 'live replay applier must never create duplicate callsigns');
      const a = st.aircraft.find((ac) => ac.id === targetEv.idA);
      const b = st.aircraft.find((ac) => ac.id === targetEv.idB);
      if (a && b && Number.isFinite(a.x) && Number.isFinite(b.x)) {
        const lat = Math.hypot(a.x - b.x, a.y - b.y);
        const vert = Math.abs(a.alt - b.alt);
        const d3 = Math.hypot(lat, vert);
        if (d3 < min3d) { min3d = d3; bestLat = lat; bestVert = vert; }
      }
    }
    return { bestLat, bestVert };
  };

  const firstPass = measureNearCpa();
  assert.ok(firstPass.bestLat !== null && Math.abs(firstPass.bestLat - loggedLat) <= 100,
    `live root-cause replay should match logged CPA lateral separation (${Math.round(firstPass.bestLat)} vs ${loggedLat} ft)`);
  assert.ok(firstPass.bestVert !== null && Math.abs(firstPass.bestVert - loggedVert) <= 100,
    `live root-cause replay should match logged CPA vertical separation (${Math.round(firstPass.bestVert)} vs ${loggedVert} ft)`);

  // Jump backward to CPA -15s, then re-play through CPA: must stay bit-exact with zero duplicate spawns.
  applier.seekSteps(Math.round(win.cpaJumpSec / 0.05));
  assert.ok(Math.abs(liveSim.t - win.cpaJumpSec) <= 0.1, 'CPA -15s seek should land at cpaJumpSec');
  const secondPass = measureNearCpa();
  assert.ok(Math.abs(secondPass.bestLat - firstPass.bestLat) <= 1 && Math.abs(secondPass.bestVert - firstPass.bestVert) <= 1,
    're-playing forward after jumping back to CPA -15s should remain deterministic');

  // Untrusted file safety: prototype-pollution keys inside replaySnapshots must be rejected.
  const poisoned = JSON.parse(serializedJson);
  const poisonedEntry = structuredClone(poisoned.replaySnapshots[key]);
  Object.defineProperty(poisonedEntry.snapshot, '__proto__', { value: { polluted: true }, enumerable: true });
  poisoned.replaySnapshots[key] = poisonedEntry;
  assert.throws(
    () => validateAndNormalizeDataset(poisoned, 'poisoned.hotspot.json'),
    /forbidden property name/i,
    'validateAndNormalizeDataset must reject prototype-pollution keys inside replaySnapshots',
  );
});
