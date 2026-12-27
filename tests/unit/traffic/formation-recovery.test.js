// Verifies 2-ship CT-156 Harvard recovery modes (OHB-Stream, GULAP/Closed, SI Wing Landing),
// all 10 coupled exemptions, external/orphan deconfliction, and Replay/Monte Carlo pipeline parity.
// Covers TR-268 across formation-recovery, sim, deconflict, radio, Monte Carlo, worker, and reports.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeFormationShare,
  formationShareIdSuffix,
  isCoupledWingman,
} from '../../../src/modules/traffic/formation-recovery.js';
import {
  FIELD_ELEV_FT,
  THRESHOLD_29L,
  DEPARTURE_END_29L,
  RUNWAY_WIDTH_FT,
  runwayFrameFt,
} from '../../../src/modules/traffic/airfield.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { setFieldTemperature } from '../../../src/modules/traffic/weather.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import { aircraftRows } from '../../../src/modules/traffic/readouts.js';
import {
  buildSingleScenarioSpec,
  buildStudyMatrixCampaign,
  buildScenarioSetup,
  runMonteCarloScenario,
  runMonteCarloUntil,
} from '../../../src/modules/traffic/monte-carlo.js';
import {
  serializeSnapshotForJson,
  hydrateSnapshotFromJson,
  buildReplaySpec,
  applyReplaySnapshotToLive,
  createReplayActionApplier,
} from '../../../src/modules/traffic/hotspot-replay.js';
import { aggregateCampaign } from '../../../src/modules/traffic/hotspot-aggregate.js';
import {
  validateAndNormalizeDataset,
  summarizeShelfEntry,
  querySliceData,
  computeDeltaSlice,
} from '../../../src/modules/traffic/hotspot-worker.js';
import { buildMarkdownReport } from '../../../tools/traffic-monte-carlo/render-report.mjs';

const RWY_LEN_FT = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
const UX = (DEPARTURE_END_29L.x - THRESHOLD_29L.x) / RWY_LEN_FT;
const UY = (DEPARTURE_END_29L.y - THRESHOLD_29L.y) / RWY_LEN_FT;

function emptySetup({ windFromMagDeg = 298, windKt = 0, annexJRadio = false, pilotProfile = 'ideal' } = {}) {
  const spec = buildSingleScenarioSpec({
    harvards: 0,
    grobs: 0,
    windFromMagDeg,
    windKt,
    windBucket: windKt > 0 ? 'custom' : 'calm',
    annexJRadio,
    pilotProfile,
    flyingDeviations: pilotProfile !== 'ideal',
    oodaPerception: pilotProfile !== 'ideal',
    seed: 101,
  });
  const setup = buildScenarioSetup(spec);
  setup.aircraft = [];
  return setup;
}

function pairHotSpotEvents(log, idA, idB) {
  log.flush();
  return log.getEvents().filter(
    (ev) => (ev.idA === idA && ev.idB === idB) || (ev.idA === idB && ev.idB === idA),
  );
}

test('TR-268 2-ship CT-156 recoveries, 10 exemptions, orphan/external logic, and Monte Carlo Replay parity', () => {
  // 1. Helper clamping, solo GROUPS.formation absence, & CT-156-only enforcement
  assert.equal(normalizeFormationShare(undefined), 0);
  assert.equal(normalizeFormationShare(-0.5), 0);
  assert.equal(normalizeFormationShare('0.25'), 0.25);
  assert.equal(normalizeFormationShare(0.8), 0.4);
  assert.equal(formationShareIdSuffix(0), '');
  assert.equal(formationShareIdSuffix(0.2), '_form_20');

  {
    const sim = createSim(emptySetup(), { seed: 1 });
    assert.throws(() => sim.spawnTwoShip({ mode: 'ohb_stream', type: 'CT-102B' }), RangeError);
    assert.throws(() => sim.spawnTwoShip({ mode: 'ohb_stream', type: 'CT-157' }), RangeError);
    const soloId = sim.spawn({ type: 'CT-156', routeId: 'PAT1', startPoint: 1 });
    const soloSt = sim.state().aircraft.find((a) => a.id === soloId);
    assert.equal(soloSt.formation, undefined);
    const soloRows = aircraftRows(sim.state(), sim.setup);
    assert.equal(soloRows[0].formationBadge, null);
  }

  // 2. Mode 1: OHB-Stream in 25 kt crosswind + Annex J radio + mixed_wing + snapshot/seek parity
  {
    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(
      emptySetup({ windFromMagDeg: 28, windKt: 25, annexJRadio: true, pilotProfile: 'mixed_wing' }),
      { seed: 7, hotSpotLog: log },
    );
    const { leadId, wingId, flightId } = sim.spawnTwoShip({ mode: 'ohb_stream', milesBack: 2.0 });
    assert.ok(flightId.includes(leadId) && flightId.includes(wingId));

    const st0 = sim.state();
    const lead0 = st0.aircraft.find((a) => a.id === leadId);
    const wing0 = st0.aircraft.find((a) => a.id === wingId);
    assert.ok(lead0.formation && wing0.formation);
    assert.equal(lead0.formation.coupled, true);
    assert.equal(wing0.formation.coupled, true);
    assert.equal(isCoupledWingman(wing0), true);
    for (const [k, v] of Object.entries(wing0.formation)) {
      assert.ok(v === null || ['string', 'number', 'boolean'].includes(typeof v), `Expected flat primitive for formation.${k}`);
    }
    const rows0 = aircraftRows(st0, sim.setup);
    assert.equal(rows0.find((r) => r.id === leadId)?.formationBadge, '2-SHIP #1');
    assert.equal(rows0.find((r) => r.id === wingId)?.formationBadge, '2-SHIP #2');

    let preSplitSnap = null;
    let decoupledAt = -1;
    let decoupleTrackDeg = 0;
    let wingStartedBreakAt = -1;
    let prevWingAlt = wing0.alt;
    let maxWingAltJumpFt = 0;
    let coupledWingCalls = 0;
    let leadFlightCalls = 0;
    let wingPostSplitCalls = 0;
    let seenWingTouchAndGo = false;

    for (let stepT = 0.25; stepT <= 360; stepT += 0.25) {
      sim.stepTo(stepT);
      const st = sim.state();
      const l = st.aircraft.find((a) => a.id === leadId);
      const w = st.aircraft.find((a) => a.id === wingId);
      assert.ok(l && w, `Aircraft missing at t=${stepT}`);
      assert.ok(Number.isFinite(w.x) && Number.isFinite(w.y) && Number.isFinite(w.alt));
      assert.ok(w.alt >= FIELD_ELEV_FT - 0.5, `Wing below field elev at t=${stepT}: ${w.alt}`);
      maxWingAltJumpFt = Math.max(maxWingAltJumpFt, Math.abs(w.alt - prevWingAlt));
      prevWingAlt = w.alt;
      assert.equal(st.tally.collisions, 0);
      assert.equal(
        st.conflicts.some((c) => (c.a === leadId && c.b === wingId) || (c.a === wingId && c.b === leadId)),
        false,
        `Self-conflict between coupled/splitting ${leadId}/${wingId} at t=${stepT}`,
      );
      if (!preSplitSnap && stepT >= 10 && w.formation?.coupled) preSplitSnap = sim.snapshot();
      if (decoupledAt < 0 && w.formation && !w.formation.coupled) {
        decoupledAt = stepT;
        decoupleTrackDeg = w.trackDeg ?? w.headingDeg;
      }
      if (decoupledAt >= 0 && wingStartedBreakAt < 0) {
        const dHdg = Math.abs((((w.trackDeg ?? w.headingDeg) - decoupleTrackDeg + 540) % 360) - 180);
        if (dHdg > 8) wingStartedBreakAt = stepT;
      }
      if (w.landed || w.phase === 'climb' || sim.throughput().harvardLandings >= 2) seenWingTouchAndGo = true;
    }

    assert.ok(preSplitSnap, 'Should capture pre-split OHB snapshot');
    assert.ok(decoupledAt > 0, 'OHB-Stream should decouple at Lead break');
    assert.ok(wingStartedBreakAt >= decoupledAt + 2.5, `Expected ~3.0 s trail before #2 break (${wingStartedBreakAt - decoupledAt})`);
    assert.ok(maxWingAltJumpFt < 80, `Expected smooth #2 vertical path (max step ${maxWingAltJumpFt} ft)`);
    assert.ok(seenWingTouchAndGo, 'Wing should complete post-split OHB circuit through runway/upwind');
    assert.equal(pairHotSpotEvents(log, leadId, wingId).length, 0);

    for (const msg of sim.comms()) {
      const tx = String(msg.text ?? '');
      if (msg.speaker === `${leadId} flight` && msg.role === 'pilot' && tx.includes('flight')) leadFlightCalls++;
      if (msg.speaker === wingId && msg.role === 'pilot') {
        if ((msg.t ?? 0) < decoupledAt - 0.1) coupledWingCalls++;
        if ((msg.t ?? 0) > decoupledAt + 1.0) wingPostSplitCalls++;
      }
    }
    assert.ok(leadFlightCalls >= 1, 'Lead should call for the flight on CH3 while coupled');
    assert.equal(coupledWingCalls, 0, '#2 should stay radio-silent while coupled');
    assert.ok(wingPostSplitCalls >= 1, '#2 should resume normal solo CH3 calls after decoupling');

    // Deterministic snapshot -> restore -> seek parity
    const refAfter = sim.state().aircraft.find((a) => a.id === wingId);
    const snapT = sim.t;
    sim.restore(preSplitSnap);
    sim.seek(snapT);
    const restoredAfter = sim.state().aircraft.find((a) => a.id === wingId);
    assert.ok(Math.hypot(restoredAfter.x - refAfter.x, restoredAfter.y - refAfter.y) < 1e-6);
    assert.ok(Math.abs(restoredAfter.alt - refAfter.alt) < 1e-6);
  }

  // 3. Mode 2: High-Speed 10 NM Clean GULAP (stays coupled -> ohb_stream) & GULAP Closed (midfield 3,625 ft 60 deg zoom-closed split + 3.0 s trail, Catch A backstop)
  {
    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(emptySetup({ windFromMagDeg: 298, windKt: 10, annexJRadio: true }), { seed: 13, hotSpotLog: log });
    const { leadId, wingId } = sim.spawnTwoShip({ mode: 'gulap_closed', milesBack: 10.0 });
    let minWingAglOverRwy = Infinity;
    let maxGulapKias = 0;
    let sawDirtyOnGulap = false;
    let sawSplit = false;
    let splitAlongFt = 0;
    let sawGulap10 = false;
    let sawGulap5 = false;
    let wingPulledUpAfterTrail = false;
    let decoupledAt = -1;

    for (let stepT = 0.25; stepT <= 260; stepT += 0.25) {
      sim.stepTo(stepT);
      const st = sim.state();
      const l = st.aircraft.find((a) => a.id === leadId);
      const w = st.aircraft.find((a) => a.id === wingId);
      const { alongFt } = runwayFrameFt(w.x, w.y, THRESHOLD_29L, UX, UY);
      if (l.phase === 'gulap') {
        maxGulapKias = Math.max(maxGulapKias, l.kt ?? l.iasKt ?? 0);
        if (l.config && l.config !== 'Clean') sawDirtyOnGulap = true;
      }
      if (alongFt >= 0 && alongFt <= RWY_LEN_FT && (w.phase === 'gulap' || w.phase === 'go_around')) {
        minWingAglOverRwy = Math.min(minWingAglOverRwy, w.alt - FIELD_ELEV_FT);
      }
      if (w.formation && !w.formation.coupled && decoupledAt < 0) {
        decoupledAt = stepT;
        sawSplit = true;
        splitAlongFt = runwayFrameFt(l.x, l.y, THRESHOLD_29L, UX, UY).alongFt;
      }
      if (decoupledAt >= 0 && (w.phase === 'closed_pattern' || w.phase === 'downwind')) wingPulledUpAfterTrail = true;
      assert.equal(st.tally.collisions, 0);
    }
    for (const msg of sim.comms()) {
      if (msg.kind === 'pilot_gulap_10dme' && msg.text.includes('10 miles, GULAP closed')) sawGulap10 = true;
      if (msg.kind === 'tower_gulap_clearance' && msg.text.includes('cleared GULAP closed RWY 29L')) sawGulap5 = true;
    }
    assert.ok(sawGulap10 && sawGulap5, '10 NM GULAP Closed must call 10 DME -> 5 DME clearance');
    assert.ok(maxGulapKias >= 245, `GULAP run-in must fly high-speed ~251-255 KIAS (got ${maxGulapKias.toFixed(1)})`);
    assert.equal(sawDirtyOnGulap, false, 'GULAP must stay strictly Clean (gear UP, flaps UP)');
    assert.ok(sawSplit && splitAlongFt >= 3400, `GULAP Closed should split at true midfield ~3,625 ft (got ${splitAlongFt.toFixed(0)} ft)`);
    assert.ok(minWingAglOverRwy >= 290, `GULAP wing must stay at/above 300 ft AGL deck (${minWingAglOverRwy.toFixed(1)} ft AGL)`);
    assert.ok(wingPulledUpAfterTrail, 'GULAP Closed #2 should pull 60-deg zoom-closed after 3.0 s trail');
    const gulapPairEvs = pairHotSpotEvents(log, leadId, wingId);
    assert.equal(gulapPairEvs.every((e) => !e.nmac && !e.collision && e.maxTier === 0), true, 'GULAP Closed pair stays collision/NMAC/abort-free');

    // GULAP (non-closed: stays COUPLED past departure end into ohb_stream) & GULAP Closed in calm, rxw_25 (19M/25), and lxw_25 (208M/25):
    for (const gMode of ['gulap', 'gulap_closed']) {
      for (const wCfg of [
        { windFromMagDeg: 298, windKt: 0 },
        { windFromMagDeg: 19, windKt: 25 },
        { windFromMagDeg: 208, windKt: 25 },
      ]) {
        const gLog = createHotSpotLog({ warmupSec: 0 });
        const gSim = createSim(emptySetup({ ...wCfg, annexJRadio: true }), { seed: 15, hotSpotLog: gLog });
        const gPair = gSim.spawnTwoShip({ mode: gMode, milesBack: 6.0 });
        let minG = Infinity;
        let sawGSplit = false;
        let stayedCoupledPastDep = false;
        let transitionedToOhb = false;
        for (let stT = 0.25; stT <= 260; stT += 0.25) {
          gSim.stepTo(stT);
          const st = gSim.state();
          const ll = st.aircraft.find((a) => a.id === gPair.leadId);
          const wl = st.aircraft.find((a) => a.id === gPair.wingId);
          assert.ok(ll && wl && ll.status !== 'ejected' && wl.status !== 'ejected', `${gMode} (${wCfg.windFromMagDeg}/${wCfg.windKt}) must not eject`);
          assert.notEqual(ll.phase, 'breakout', `${gMode} Lead must not trigger self-breakout (${wCfg.windFromMagDeg}/${wCfg.windKt})`);
          assert.notEqual(wl.phase, 'breakout', `${gMode} Wing must not trigger self-breakout (${wCfg.windFromMagDeg}/${wCfg.windKt})`);
          const { alongFt } = runwayFrameFt(wl.x, wl.y, THRESHOLD_29L, UX, UY);
          if (alongFt >= 0 && alongFt <= RWY_LEN_FT && (wl.phase === 'gulap' || wl.phase === 'go_around')) {
            minG = Math.min(minG, wl.alt - FIELD_ELEV_FT);
          }
          if (alongFt >= RWY_LEN_FT && wl.formation?.coupled) stayedCoupledPastDep = true;
          if (ll.formation?.mode === 'ohb_stream') transitionedToOhb = true;
          if (wl.formation && !wl.formation.coupled) sawGSplit = true;
          assert.equal(st.tally.collisions, 0);
          assert.equal(
            st.conflicts.some((c) => (c.a === gPair.leadId && c.b === gPair.wingId) || (c.a === gPair.wingId && c.b === gPair.leadId)),
            false,
          );
        }
        assert.ok(minG >= 290, `${gMode} must stay >= 300 ft AGL over 29L (${minG.toFixed(1)} ft AGL)`);
        if (gMode === 'gulap') {
          assert.ok(stayedCoupledPastDep && transitionedToOhb, `Non-closed gulap must stay coupled past departure end and transition to ohb_stream (${wCfg.windFromMagDeg}/${wCfg.windKt})`);
        } else {
          assert.ok(sawGSplit, `gulap_closed must split cleanly (${wCfg.windFromMagDeg}/${wCfg.windKt})`);
        }
        const pairEvs = pairHotSpotEvents(gLog, gPair.leadId, gPair.wingId);
        assert.equal(
          pairEvs.every((e) => !e.nmac && !e.collision && e.maxTier === 0),
          true,
          `${gMode} (${wCfg.windFromMagDeg}/${wCfg.windKt}) stays collision/NMAC/abort-free`,
        );
      }
    }

    // Verify Catch A Tower gate backstop blocks closed pull-up when unbroken Initial traffic somehow remains on PAT1
    const simBlocked = createSim(emptySetup({ windFromMagDeg: 298, windKt: 10, annexJRadio: true }), { seed: 17 });
    const g = simBlocked.spawnTwoShip({ mode: 'gulap_closed', milesBack: 2.0 });
    simBlocked.spawn({ type: 'CT-156', routeId: 'PAT1', startPoint: 8, delaySec: 15 });
    for (let stepT = 0.5; stepT <= 120; stepT += 0.5) simBlocked.stepTo(stepT);
    const towerBlockedText = simBlocked.comms()
      .filter((m) => {
        const txt = String(m.text ?? '').toLowerCase();
        return m.speaker === g.leadId || m.speaker === g.wingId || txt.includes(g.leadId.toLowerCase()) || txt.includes(g.wingId.toLowerCase());
      })
      .map((m) => String(m.text ?? '').toLowerCase())
      .join(' | ');
    assert.ok(
      towerBlockedText.includes('unable') || towerBlockedText.includes('extend'),
      `Expected Catch A unable/extend when initial occupied, got: ${towerBlockedText}`,
    );
  }

  // 4. Mode 3: SI Wing Landing (<= 15 kt dry xwind lands coupled at +/-20 ft; > 15 kt xwind executes coupled 200 ft AGL low approach -> ohb_stream, CFFTS Ch 8 para 1c p. 96)
  {
    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(emptySetup({ windFromMagDeg: 28, windKt: 12, annexJRadio: true }), { seed: 19, hotSpotLog: log });
    const { leadId, wingId } = sim.spawnTwoShip({ mode: 'si_wing_landing', milesBack: 2.0 });
    let sawParallelRolloutBelowClamp = false;
    let sawTurnOffDecoupleAndReclamp = false;
    let prevDistAfterTurn = 0;

    for (let stepT = 0.25; stepT <= 240; stepT += 0.25) {
      sim.stepTo(stepT);
      const st = sim.state();
      const l = st.aircraft.find((a) => a.id === leadId);
      const w = st.aircraft.find((a) => a.id === wingId);
      if (!l || !w) break;
      assert.ok(w.alt >= FIELD_ELEV_FT - 0.5, `SI Wing dipped below concrete: ${w.alt}`);
      assert.equal(st.tally.collisions, 0);

      if (l.onGround && w.onGround) {
        const lSigned = (l.x - THRESHOLD_29L.x) * UY - (l.y - THRESHOLD_29L.y) * UX;
        const wSigned = (w.x - THRESHOLD_29L.x) * UY - (w.y - THRESHOLD_29L.y) * UX;
        const sep = Math.hypot(l.x - w.x, l.y - w.y);
        if (w.formation?.wingLandingRollout) {
          assert.ok(Math.abs(lSigned) <= RUNWAY_WIDTH_FT['29L'] * 0.5);
          assert.ok(Math.abs(wSigned) <= RUNWAY_WIDTH_FT['29L'] * 0.5);
          if (lSigned <= -12 && wSigned >= 12 && sep < 150) {
            sawParallelRolloutBelowClamp = true;
          }
        } else if (w.formation && !w.formation.coupled) {
          prevDistAfterTurn = sep;
          if (!l.active || sep >= 220) sawTurnOffDecoupleAndReclamp = true;
        }
      }
    }
    const sixGreenMsg = sim.comms().find((m) => (m.speaker === `${leadId} flight` || m.speaker === leadId) && String(m.text ?? '').includes('six green'));
    assert.ok(sixGreenMsg && String(sixGreenMsg.text).includes('flight'), 'Expected flight "six green, stop left" call from Lead');
    assert.ok(sawParallelRolloutBelowClamp, 'SI Wing Landing should exempt coupled rollout pair from 250 ft clamp until turnS');
    assert.ok(sawTurnOffDecoupleAndReclamp || prevDistAfterTurn >= 200, 'Pair should decouple at turnS onto normal taxiway spacing');
    assert.equal(pairHotSpotEvents(log, leadId, wingId).length, 0);

    // Verify 12 kt left crosswind (<= 15 kt dry limit) flare de-crab / smooth touchdown handoff, rollout touch_and_go guard, & GA offset ramp-down
    const lxSim = createSim(emptySetup({ windFromMagDeg: 199, windKt: 12, annexJRadio: true }), { seed: 21 });
    const lxPair = lxSim.spawnTwoShip({ mode: 'si_wing_landing', milesBack: 1.5 });
    let prevL = null;
    let prevW = null;
    let checkedRolloutGuard = false;
    for (let stT = 0.05; stT <= 65; stT += 0.05) {
      lxSim.stepTo(stT);
      const st = lxSim.state();
      const l = st.aircraft.find((a) => a.id === lxPair.leadId);
      const w = st.aircraft.find((a) => a.id === lxPair.wingId);
      if (prevL && prevW && w) {
        const wStep = Math.hypot(w.x - prevW.x, w.y - prevW.y);
        const wDh = Math.abs((((w.headingDeg - prevW.headingDeg + 540) % 360) - 180));
        assert.ok(wStep < 15, `Unexpected SI wing step jump in 12 kt xwind: ${wStep.toFixed(2)} ft`);
        assert.ok(wDh < 3, `Unexpected SI wing heading snap in 12 kt xwind: ${wDh.toFixed(2)} deg`);
        if (l.onGround && !prevL.onGround) {
          assert.ok(Math.hypot(l.x - prevL.x, l.y - prevL.y) < 15, 'Lead should not jump laterally at touchdown');
        }
        if (!checkedRolloutGuard && w.onGround && w.formation?.wingLandingRollout) {
          checkedRolloutGuard = true;
          assert.equal(lxSim.command(lxPair.wingId, 'touch_and_go'), false, 'Coupled rollout #2 must reject solo touch_and_go');
        }
      }
      prevL = l ? { ...l } : null;
      prevW = w ? { ...w } : null;
    }
    assert.equal(checkedRolloutGuard, true);

    const gaSim = createSim(emptySetup({ windFromMagDeg: 199, windKt: 12, annexJRadio: true }), { seed: 22 });
    const gaPair = gaSim.spawnTwoShip({ mode: 'si_wing_landing', milesBack: 1.5 });
    let gaCmdAt = 0;
    let sawOffsetOnApproach = false;
    let sawCenterlineRealigned = false;
    for (let stT = 0.25; stT <= 120; stT += 0.25) {
      gaSim.stepTo(stT);
      const lead = gaSim.state().aircraft.find((a) => a.id === gaPair.leadId);
      const { alongFt, acrossFt } = runwayFrameFt(lead.x, lead.y, THRESHOLD_29L, UX, UY);
      if (!gaCmdAt && alongFt > -1000) {
        sawOffsetOnApproach = Math.abs(acrossFt) > 10;
        assert.equal(gaSim.command(gaPair.leadId, 'go_around'), true);
        gaCmdAt = stT;
      } else if (gaCmdAt && (lead.phase === 'go_around' || lead.phase === 'climb') && alongFt >= 0 && Math.abs(acrossFt) < 5) {
        sawCenterlineRealigned = true;
        break;
      }
    }
    assert.ok(gaCmdAt > 0 && sawOffsetOnApproach, 'SI Wing Landing Lead should hold half-runway offset on approach');
    assert.ok(sawCenterlineRealigned, 'Go-around should realign Lead onto RWY 29L centerline (< 5 ft)');

    // Verify > 15 kt dry crosswind (199M / 25 kt): NO wing landing touchdown -> coupled 200 ft AGL low approach -> ohb_stream!
    const xwSim = createSim(emptySetup({ windFromMagDeg: 199, windKt: 25, annexJRadio: true }), { seed: 24 });
    const xwPair = xwSim.spawnTwoShip({ mode: 'si_wing_landing', milesBack: 3.5 });
    let xwMinAgl = Infinity;
    let xwTouchedDown = false;
    let xwBecameOhb = false;
    let xwStayedCoupledAtLowApp = false;
    for (let stT = 0.25; stT <= 180; stT += 0.25) {
      xwSim.stepTo(stT);
      const st = xwSim.state();
      const l = st.aircraft.find((a) => a.id === xwPair.leadId);
      const w = st.aircraft.find((a) => a.id === xwPair.wingId);
      if (l.onGround || w.onGround) xwTouchedDown = true;
      xwMinAgl = Math.min(xwMinAgl, l.alt - FIELD_ELEV_FT, w.alt - FIELD_ELEV_FT);
      if (l.formation?.mode === 'ohb_stream') {
        xwBecameOhb = true;
        if (w.formation?.coupled) xwStayedCoupledAtLowApp = true;
      }
      assert.equal(st.tally.collisions, 0);
    }
    assert.equal(xwTouchedDown, false, 'si_wing_landing must NOT touch down in > 15 kt crosswind (CFFTS Ch 8 para 1c)');
    assert.ok(xwMinAgl >= 170, `si_wing_landing xwind low approach must stay >= ~200 ft AGL (min ${xwMinAgl.toFixed(1)} ft AGL)`);
    assert.ok(xwBecameOhb && xwStayedCoupledAtLowApp, 'si_wing_landing xwind low approach must transition coupled to ohb_stream');
    assert.ok(xwSim.comms().some((m) => m.kind === 'pilot_final' && m.text.includes('six green, low approach')), 'Expected "six green, low approach" call in > 15 kt xwind');
    assert.equal(xwSim.comms().some((m) => m.kind === 'tower_landing_clearance' && m.text.includes('stop on')), false, 'Xwind low approach must NOT say "stop on"');
  }

  // 5. External deconfliction (Lead evades, #2 tracks coupled) + Orphan decoupling on Lead breakout/removal
  {
    const log = createHotSpotLog({ warmupSec: 0 });
    const sim = createSim(emptySetup({ windFromMagDeg: 298, windKt: 10 }), { seed: 23, hotSpotLog: log });
    const { leadId, wingId } = sim.spawnTwoShip({ mode: 'ohb_stream', milesBack: 2.0 });
    // Conflicting solo Harvard right ahead on Initial/break
    sim.spawn({ type: 'CT-156', routeId: 'ENT1', startPoint: 1, backFt: 1.75 * 6076.12 });
    sim.stepTo(25);
    let wingState = sim.state().aircraft.find((a) => a.id === wingId);
    assert.equal(wingState.formation?.coupled, true, '#2 must remain coupled during external initial traffic');
    log.flush();
    assert.equal(log.getEvents().some((e) => (e.idA === wingId || e.idB === wingId) && e.idA !== leadId && e.idB !== leadId && Boolean(e.hasDeconflict)), false);

    // TR-272 Branch 6: coupled flights manoeuvre as one unit on breakout (#2 stays coupled on Lead's wing),
    // while engine failure / Lead removal cleanly orphans #2, and sim.remove(leadId, { flight: true }) removes both.
    const brokeOut = sim.command(leadId, 'breakout');
    assert.equal(brokeOut, true);
    sim.stepTo(30);
    const leadAfterBo = sim.state().aircraft.find((a) => a.id === leadId);
    const wingAfterBo = sim.state().aircraft.find((a) => a.id === wingId);
    assert.equal(wingAfterBo.formation?.coupled, true, '#2 must stay coupled during Lead breakout');
    const sepBo30 = Math.hypot(leadAfterBo.x - wingAfterBo.x, leadAfterBo.y - wingAfterBo.y, leadAfterBo.alt - wingAfterBo.alt);
    assert.ok(sepBo30 < 420, `Coupled #2 breakout transient separation should stay bounded (got ${sepBo30.toFixed(0)} ft)`);
    sim.stepTo(40);
    const leadAfterBo40 = sim.state().aircraft.find((a) => a.id === leadId);
    const wingAfterBo40 = sim.state().aircraft.find((a) => a.id === wingId);
    const sepBo40 = Math.hypot(leadAfterBo40.x - wingAfterBo40.x, leadAfterBo40.y - wingAfterBo40.y, leadAfterBo40.alt - wingAfterBo40.alt);
    assert.ok(sepBo40 < 280, `Coupled #2 should close smoothly back onto Lead during breakout (got ${sepBo40.toFixed(0)} ft)`);

    // Lead engine failure (PFL) cleanly orphans #2 without crash/NaN
    const pflCmd = sim.command(leadId, 'pfl_current');
    assert.equal(pflCmd, true);
    sim.stepTo(35);
    const wingAfterPfl = sim.state().aircraft.find((a) => a.id === wingId);
    assert.equal(wingAfterPfl.formation?.coupled, false, 'Lead PFL must orphan #2');
    assert.ok(Number.isFinite(wingAfterPfl.x) && Number.isFinite(wingAfterPfl.y));

    // sim.remove(leadId) cleanly orphans #2; sim.remove(leadId, { flight: true }) removes both
    const simRm = createSim(emptySetup({ windFromMagDeg: 298, windKt: 10 }), { seed: 29 });
    const pairRm = simRm.spawnTwoShip({ mode: 'ohb_stream', milesBack: 2.0 });
    simRm.stepTo(5);
    assert.equal(simRm.remove(pairRm.leadId), true);
    simRm.stepTo(10);
    const wingRm = simRm.state().aircraft.find((a) => a.id === pairRm.wingId);
    assert.ok(wingRm && wingRm.formation?.coupled === false && Number.isFinite(wingRm.x) && Number.isFinite(wingRm.y));

    const pairFlightRm = simRm.spawnTwoShip({ mode: 'ohb_stream', milesBack: 3.0 });
    assert.equal(simRm.remove(pairFlightRm.leadId, { flight: true }), true);
    assert.equal(simRm.state().aircraft.some((a) => a.id === pairFlightRm.leadId || a.id === pairFlightRm.wingId), false);
  }

  // 6. Monte Carlo opt-in formationShare, warmup isolation, 0 ft Replay parity, & 6-whitelist sync
  {
    const baseStudy = buildStudyMatrixCampaign({ studyHours: 1, formationShare: 0 });
    assert.equal(baseStudy.some((s) => s.scenarioId.includes('_form_')), false);
    const formStudy = buildStudyMatrixCampaign({ studyHours: 1, formationShare: 0.3 });
    assert.equal(formStudy.every((s) => s.scenarioId.includes('_form_30')), true);

    const warmupSpec = buildSingleScenarioSpec({
      harvards: 6,
      grobs: 0,
      durationSec: 120,
      warmupSec: 450,
      formationShare: 0.35,
      annexJRadio: true,
      seed: 7,
    });
    const warmupRes = runMonteCarloScenario(warmupSpec);
    assert.equal(warmupRes.metrics.formationStats?.formationPairCount ?? 0, 0, 'Warmup formations must stay excluded from post-warmup KPIs');

    const activeSpec = buildSingleScenarioSpec({
      harvards: 6,
      grobs: 2,
      durationSec: 1800,
      warmupSec: 60,
      formationShare: 0.35,
      annexJRadio: true,
      seed: 1,
    });
    const activeRes = runMonteCarloScenario(activeSpec);
    assert.equal(activeRes.metrics.spawnFailures.harvard, 0);
    assert.ok(activeRes.metrics.realizedH <= 6.2, `Harvard fleet ceiling respected (got ${activeRes.metrics.realizedH})`);
    assert.ok((activeRes.metrics.formationStats?.formationPairCount ?? 0) > 0, 'Expected post-warmup 2-ship formation spawns');

    // Replay 0 ft parity across serialized snapshot + formationSpawns[] replayActions
    const mcRun = runMonteCarloUntil(activeSpec, 300, { recordActionsUntilSec: 1500 });
    assert.ok(mcRun.snapshot && Array.isArray(mcRun.replayActions));
    assert.ok(mcRun.replayActions.some((a) => Array.isArray(a.formationSpawns) && a.formationSpawns.length > 0), 'Expected recorded formationSpawns in replayActions');
    const jsonSnap = serializeSnapshotForJson(mcRun.snapshot);
    const hydrated = hydrateSnapshotFromJson(jsonSnap);
    assert.equal(hydrated.formationShare, 0.35);

    const built = buildReplaySpec({ scenario: { ...activeSpec, sIdx: 0 }, t: 315, cpaT: 320 }, activeSpec);
    const replaySetup = buildScenarioSetup(built.spec);
    const replaySim = createSim(replaySetup, { seed: activeSpec.seed, headless: true });
    let clockPaused = false;
    applyReplaySnapshotToLive({
      sim: replaySim,
      setup: replaySetup,
      clock: { pause: () => { clockPaused = true; } },
      replaySetup,
      snapshot: hydrated,
      eventMeta: { scenario: activeSpec },
    });
    const applier = createReplayActionApplier(replaySim, mcRun.replayActions, hydrated);
    applier.stepTo(1500);
    const liveFinal = mcRun.sim.state().aircraft;
    const replayFinal = replaySim.state().aircraft;
    assert.equal(replayFinal.length, liveFinal.length);
    let maxHorizErrFt = 0;
    let maxVertErrFt = 0;
    for (const a of liveFinal) {
      const b = replayFinal.find((x) => x.id === a.id);
      assert.ok(b, `Replay missing aircraft ${a.id}`);
      maxHorizErrFt = Math.max(maxHorizErrFt, Math.hypot(a.x - b.x, a.y - b.y));
      maxVertErrFt = Math.max(maxVertErrFt, Math.abs(a.alt - b.alt));
    }
    assert.ok(maxHorizErrFt < 0.01 && maxVertErrFt < 0.01, `Expected 0 ft replay parity (got ${maxHorizErrFt} ft / ${maxVertErrFt} ft)`);
    assert.equal(clockPaused, true);

    // Also verify arrivalWaves: 'realistic' + formationShare: 0.25 full composition + formationStatsState round-trip + 0 ft Replay parity
    const waveFormSpec = buildSingleScenarioSpec({
      harvards: 8,
      grobs: 4,
      windBucket: 'rxw_25',
      windFromMagDeg: 19,
      windKt: 25,
      durationSec: 1800,
      warmupSec: 300,
      arrivalWaves: 'realistic',
      formationShare: 0.25,
      groundDepartures: true,
      pflMode: 'realistic',
      vhfClearanceQueue: true,
      annexJRadio: true,
      pilotProfile: 'mixed_wing',
      flyingDeviations: true,
      oodaPerception: true,
      seed: 58, // a seed that has a 2-ship in the pattern before the 1,000 s snapshot
    });
    const waveFormRun = runMonteCarloScenario(waveFormSpec);
    assert.ok((waveFormRun.metrics.formationStats?.formationPairCount ?? 0) > 0, 'arrivalWaves=realistic must spawn 2-ship formations');
    assert.ok((waveFormRun.metrics.waveStats?.waveCount ?? 0) > 0);
    assert.equal(waveFormRun.metrics.tally.collisions, 0);
    const waveUntil = runMonteCarloUntil(waveFormSpec, 1000, { recordActionsUntilSec: 1500 });
    const waveSnap = hydrateSnapshotFromJson(serializeSnapshotForJson(waveUntil.snapshot));
    assert.ok((waveSnap.formationStatsState?.formationPairCount ?? 0) > 0, 'JSON snapshot round-trip must preserve formationStatsState');
    const waveBuilt = buildReplaySpec({ scenario: { ...waveFormSpec, sIdx: 0 }, t: 1010, cpaT: 1020 }, waveFormSpec);
    const waveRSetup = buildScenarioSetup(waveBuilt.spec);
    const waveRSim = createSim(waveRSetup, { seed: waveFormSpec.seed, headless: true });
    applyReplaySnapshotToLive({ sim: waveRSim, setup: waveRSetup, clock: { pause: () => {} }, replaySetup: waveRSetup, snapshot: waveSnap, eventMeta: { scenario: waveFormSpec } });
    createReplayActionApplier(waveRSim, waveUntil.replayActions, waveSnap).stepTo(1500);
    for (const a of waveUntil.sim.state().aircraft) {
      const b = waveRSim.state().aircraft.find((x) => x.id === a.id);
      assert.ok(b && Math.hypot(a.x - b.x, a.y - b.y) < 0.01 && Math.abs(a.alt - b.alt) < 0.01, 'Wave+Formation Replay 0 ft parity');
    }

    // Aggregate -> Worker Normalize/Headline/Delta -> Markdown Report parity
    const baseSpec = buildSingleScenarioSpec({
      harvards: 6,
      grobs: 2,
      durationSec: 600,
      warmupSec: 60,
      formationShare: 0,
      annexJRadio: true,
      seed: activeSpec.seed,
      track: 'tower_on',
    });
    const baseRun = runMonteCarloScenario(baseSpec);
    const baseDataset = validateAndNormalizeDataset(aggregateCampaign([baseRun], { designLabel: 'base' }), 'base.json');
    const baseMd = buildMarkdownReport(aggregateCampaign([baseRun], { designLabel: 'base' }));
    assert.equal(baseMd.includes('2-Ship CT-156 Recoveries'), false);
    assert.equal(summarizeShelfEntry({ id: 'base', dataset: baseDataset }).headline.formationPairCount, 0);

    const formRunSpec = { ...activeSpec, track: 'tower_on' };
    const formRun = runMonteCarloScenario(formRunSpec);
    const aggForm = aggregateCampaign([formRun], { designLabel: 'form35', formationShare: 0.35 });
    const normForm = validateAndNormalizeDataset(aggForm, 'form35.json');
    assert.ok(summarizeShelfEntry({ id: 'form', dataset: normForm }).headline.formationPairCount > 0);
    assert.ok(querySliceData(normForm, {}).kpis.formationPairCount > 0);
    assert.equal(buildMarkdownReport(aggForm).includes('### 2-Ship CT-156 Recoveries'), true);

    // CRN pairing guard in error_on_minus_off must NOT cross-pair mismatched formationShare arms
    const errOffForm0 = runMonteCarloScenario({ ...baseSpec, track: 'study_tower_on', errorProfile: 'none', pilotProfile: 'ideal', seed: 31 });
    const errOnForm35 = runMonteCarloScenario({ ...activeSpec, durationSec: 600, track: 'study_error_tower_on', errorProfile: 'student', pilotProfile: 'mixed_wing', flyingDeviations: true, oodaPerception: true, seed: 31 });
    const mixedDataset = validateAndNormalizeDataset(aggregateCampaign([errOffForm0, errOnForm35], { designLabel: 'mixed' }), 'mixed.json');
    const deltaIsolated = computeDeltaSlice(mixedDataset, null, {}, 'error_on_minus_off');
    assert.equal(deltaIsolated.pairedSeeds, 0, 'Mismatched formationShare arms must not pair in error_on_minus_off');
    const deltaDesign = computeDeltaSlice(normForm, baseDataset, {}, 'design_b_minus_a');
    assert.equal(deltaDesign.pairedSeeds, 1, 'Design B - A still pairs matching CRN seed across formationShare 0.35 vs 0');
    assert.ok((deltaDesign.sliceA?.formationPairCount ?? 0) > 0 && (deltaDesign.sliceB?.formationPairCount ?? 0) === 0);
  }

  // 7. TR-272 Real Formation Sim physics: 15 Wing callsigns, SI Wing Landing T&G, post-T&G 200 KIAS rejoin + live Station Change (Std/Xwind/Hot/Cold)
  try {
    // 7a. Coupled SI Wing Landing Touch-and-Go stays coupled through ground roll, climb-out, and PAT1 downwind at 3,500 ft
    setFieldTemperature(15);
    const siTgSim = createSim(emptySetup({ windFromMagDeg: 290, windKt: 10, annexJRadio: true }), { seed: 51 });
    const siTgPair = siTgSim.spawnTwoShip({ mode: 'si_wing_landing', milesBack: 2.0 });
    assert.match(siTgPair.leadId, /^[A-Z][a-z]+ \d+$/);
    siTgSim.setIntent(siTgPair.leadId, 'touch_and_go');
    let sawSiTgRoll = false;
    let sawSiTgClimbed = false;
    for (let stT = 0.5; stT <= 240; stT += 0.5) {
      siTgSim.stepTo(stT);
      const st = siTgSim.state();
      assert.equal(st.tally?.collisions ?? 0, 0, 'SI Wing Landing T&G must never collide');
      const l = st.aircraft.find((a) => a.id === siTgPair.leadId);
      const w = st.aircraft.find((a) => a.id === siTgPair.wingId);
      if (l && w) {
        if (l.alt <= FIELD_ELEV_FT + 5 && w.alt <= FIELD_ELEV_FT + 10) sawSiTgRoll = true;
        const sep = Math.hypot(l.x - w.x, l.y - w.y, l.alt - w.alt);
        if (stT > 60 && l.alt >= 3400 && w.alt >= 3350 && sep < 100 && w.formation?.coupled) sawSiTgClimbed = true;
      }
    }
    assert.equal(sawSiTgRoll, true, 'SI Wing Landing T&G should execute coupled touchdown roll');
    assert.equal(sawSiTgClimbed, true, 'SI Wing Landing T&G should climb back to 3,500 ft coupled in Echelon Right');

    // 7b. GULAP Closed post-T&G 200 KIAS / 30-40 deg bank rejoin + TRJ/SARJ + Station Change across calm, 25 kt xwind, Hot, Cold
    const weatherCases = [
      { label: 'calm', windFromMagDeg: 290, windKt: 0, tempC: 15 },
      { label: 'lxw25', windFromMagDeg: 200, windKt: 25, tempC: 15 },
      { label: 'hot', windFromMagDeg: 290, windKt: 10, tempC: 30 },
      { label: 'cold', windFromMagDeg: 290, windKt: 10, tempC: -30 },
    ];
    for (const wc of weatherCases) {
      setFieldTemperature(wc.tempC);
      const log = createHotSpotLog({ warmupSec: 0 });
      const rjSim = createSim(emptySetup({ windFromMagDeg: wc.windFromMagDeg, windKt: wc.windKt, annexJRadio: true }), { seed: 52, hotSpotLog: log });
      const { leadId, wingId } = rjSim.spawnTwoShip({ mode: 'gulap_closed', milesBack: 6.0 });
      let sawRejoining = false;
      let sawStationChange = false;
      let sawRejoinedRight = false;
      let maxLeadG = 0;
      for (let stT = 0.5; stT <= 460; stT += 0.5) {
        rjSim.stepTo(stT);
        const st = rjSim.state();
        assert.equal(st.tally?.collisions ?? 0, 0, `GULAP Closed (${wc.label}) must not collide`);
        const l = st.aircraft.find((a) => a.id === leadId);
        const w = st.aircraft.find((a) => a.id === wingId);
        if (l?.formation?.actualG) maxLeadG = Math.max(maxLeadG, l.formation.actualG);
        if (w?.formation?.phase === 'rejoining') sawRejoining = true;
        if (w?.formation?.phase === 'station_change') sawStationChange = true;
        if (sawStationChange && w?.formation?.coupled && w.formation.phase === 'coupled' && w.formation.side === -1) {
          sawRejoinedRight = true;
        }
      }
      log.flush();
      assert.ok(maxLeadG < 4.5, `GULAP Closed (${wc.label}) Lead G must stay smooth (< 4.5 G, got ${maxLeadG})`);
      assert.equal(sawRejoining, true, `GULAP Closed (${wc.label}) must enter post-T&G rejoin`);
      assert.equal(sawStationChange, true, `GULAP Closed (${wc.label}) must fly live Station Change`);
      assert.equal(sawRejoinedRight, true, `GULAP Closed (${wc.label}) must finish rejoined in Echelon Right`);
      assert.equal(pairHotSpotEvents(log, leadId, wingId).length, 0, `GULAP Closed (${wc.label}) must log 0 self-hotspot events`);
      const flightComms = rjSim.comms().filter((m) => String(m.speaker ?? '').includes('flight') || String(m.text ?? '').includes('flight'));
      assert.ok(flightComms.length >= 2, `GULAP Closed (${wc.label}) must use single flight callsign on R/T`);
    }

    // 7c. OHB-Stream T&G also rejoins in the circuit after split T&G
    setFieldTemperature(15);
    const ohbRjSim = createSim(emptySetup({ windFromMagDeg: 290, windKt: 10, annexJRadio: true }), { seed: 53 });
    const ohbPair = ohbRjSim.spawnTwoShip({ mode: 'ohb_stream', milesBack: 3.0 });
    ohbRjSim.setIntent(ohbPair.leadId, 'touch_and_go');
    let ohbRejoined = false;
    let ohbSawRj = false;
    for (let stT = 0.5; stT <= 460; stT += 0.5) {
      ohbRjSim.stepTo(stT);
      const st = ohbRjSim.state();
      assert.equal(st.tally?.collisions ?? 0, 0);
      const w = st.aircraft.find((a) => a.id === ohbPair.wingId);
      if (w?.formation?.phase === 'rejoining') ohbSawRj = true;
      if (ohbSawRj && w?.formation?.coupled && w.formation.phase === 'coupled') ohbRejoined = true;
    }
    assert.equal(ohbRejoined, true, 'OHB-Stream T&G must rejoin in the circuit after split touch-and-go');

    // 7d. TR-274 coupled Lead stepLead + pre-step sync: tight echelon tracking without inverted bank spikes or blowouts
    for (const cfg of [
      { mode: 'ohb_stream', milesBack: 5.0 },
      { mode: 'si_wing_landing', milesBack: 8.0 },
    ]) {
      const trSim = createSim(emptySetup({ windFromMagDeg: 260, windKt: 15 }), { seed: 54 });
      const trPair = trSim.spawnTwoShip(cfg);
      let maxWingBank = 0;
      let maxSep = 0;
      for (let stT = 0.25; stT <= 240; stT += 0.25) {
        trSim.stepTo(stT);
        const st = trSim.state();
        const l = st.aircraft.find((a) => a.id === trPair.leadId);
        const w = st.aircraft.find((a) => a.id === trPair.wingId);
        if (!l || !w || !w.formation?.coupled || l.onGround || w.onGround) {
          if (stT > 5) break;
          continue;
        }
        maxWingBank = Math.max(maxWingBank, Math.abs(w.bankDeg ?? 0));
        maxSep = Math.max(maxSep, w.formation.sep3dFt ?? 0);
      }
      assert.ok(maxWingBank < 65, `TR-274 ${cfg.mode} coupled #2 bank must stay upright (< 65 deg, got ${maxWingBank.toFixed(1)})`);
      assert.ok(maxSep > 0 && maxSep < 80, `TR-274 ${cfg.mode} coupled #2 must stay in tight echelon (< 80 ft, got ${maxSep.toFixed(1)})`);
    }
  } finally {
    setFieldTemperature(15);
  }
});
