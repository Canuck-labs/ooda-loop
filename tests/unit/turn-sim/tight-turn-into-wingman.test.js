// Checks aircraft-relative positive seat G, full-power upright/oblique-climbing recovery after tight turn-ins, simultaneous 3D live cone moves, TRJ capture at the 200 ft decision point, and upright Fluid Terminate.
// Serves TS-R1, TS-R11, TS-250, TS-251, TS-253, and TS-254 (spec.md §7d, §7e, §8, §11).
// Sources: positive seat G > 0 G and <= 7 G physical limit (the owner's ruling & 11 Nov 2026, TESTING.md §8); full-power boards-in reversal, < 145° tactical bank, simultaneous 3D station move, and upright Terminate (the owner's ruling, TS-250, TS-253, TS-254); ±0.4 x slant cone wedge (SMM 12.29 para 69, TS-251); 200 ft TRJ decision point (the owner's ruling, TS-253 as amended); 450 ft bubble kiss (SMM 16.17 para 44c), 33.4 ft collision limit (SMM 12.27 para 65), and ±100 ft shared margin (TESTING.md §2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { G_FTPS2 } from '../../../src/core/units.js';
import { dot3 } from '../../../src/modules/turn-sim/live/attitude.js';
import { DEBUG_SCENARIOS } from '../../../src/modules/turn-sim/live/debug-scenarios.js';
import { STEP_SEC } from '../../../src/modules/turn-sim/live/flight.js';
import { createFormation } from '../../../src/modules/turn-sim/live/formation.js';
import { judge } from '../../../src/modules/turn-sim/live/judge.js';
import { torqueReadout } from '../../../src/modules/turn-sim/live/power.js';
import { WINGSPAN_FT } from '../../../src/modules/turn-sim/live/slots.js';

const TIGHT_TURN_KEYS = ['hard4g-into-1000', 'hard4g-into-500', 'steep3g-into-500-high'];
const SETTLE_AFTER_SEC = 35; // generous post-rollout settle window (TESTING.md §2: no tight time gate)
// The rejoin now leaves the line at 200 ft and flows up through Route (the owner's ruling, TS-253, TS-259), a longer way in than
// the old 100 ft capture. Generous, with no tight time gate: it must end settled in echelon.
const TRJ_SETTLE_SEC = 60;
const MAX_OVERBANK_DEG = 145; // stated reason: tactical overbank / oblique climb (~95-120°) reverses over the top, never rolling underneath through 180° inverted
const MAX_TERMINATE_BANK_DEG = 90; // stated reason: administrative Terminate return to fighting wing stays upright without random rolls (the owner's ruling)
const POS_MARGIN_FT = 100; // shared position margin from TESTING.md §2

const slantOf = (lead, two) => Math.hypot(
  two.xFt - lead.xFt,
  two.yFt - lead.yFt,
  (two.altAboveFt ?? 0) - (lead.altAboveFt ?? 0),
);

function runDebugScenario(key, settleSec = SETTLE_AFTER_SEC) {
  const sc = DEBUG_SCENARIOS.find((s) => s.key === key);
  assert.ok(sc, `found debug scenario ${key}`);
  const f = createFormation({ ships: 2, ...sc.options });
  sc.setup(f);
  const t0 = f.state.tSec;
  const fired = new Set();
  const turnEventSec = sc.events[0].atSec;
  const rollOutEventSec = sc.events[sc.events.length - 1].atSec;
  const totalSteps = Math.round((rollOutEventSec + settleSec) / STEP_SEC);

  let minSlantFt = Infinity;
  let minSlantDuringTurnFt = Infinity;
  let minSeatG = Infinity;
  let maxSeatG = -Infinity;
  let minBodyUpG = Infinity;
  let maxAbsBankDeg = 0;
  let prevSlantFt = null;
  let postMissOpenSamples = 0;
  let postMissIdleSec = 0;
  let minPostMissTorquePct = Infinity;
  let postMissBoardsSteps = 0;
  let trjCaptureSlantFt = null;

  for (let i = 0; i < totalSteps; i++) {
    const elapsed = f.state.tSec - t0;
    for (let j = 0; j < sc.events.length; j++) {
      if (!fired.has(j) && elapsed >= sc.events[j].atSec - 1e-6) {
        fired.add(j);
        sc.events[j].run(f);
      }
    }
    const hadLiveWing = Boolean(f.state.liveWing);
    f.step();
    const [lead, two] = f.state.aircraft;
    const slantFt = slantOf(lead, two);
    if (!hadLiveWing && f.state.liveWing && trjCaptureSlantFt === null) {
      trjCaptureSlantFt = slantFt;
    }
    minSlantFt = Math.min(minSlantFt, slantFt);
    minSeatG = Math.min(minSeatG, two.g ?? 1);
    maxSeatG = Math.max(maxSeatG, two.g ?? 1);
    maxAbsBankDeg = Math.max(maxAbsBankDeg, Math.abs(two.bankDeg ?? 0));

    const fw = f.state.fwWing;
    if (fw?.st?.bodyUp && fw?.st?.accPerp) {
      const bodyUpG = (dot3(fw.st.accPerp, fw.st.bodyUp) + fw.st.bodyUp.z * G_FTPS2) / G_FTPS2;
      minBodyUpG = Math.min(minBodyUpG, bodyUpG);
    }

    // Track post-pass opening window while stretched outside turn station (> 800 ft) and Lead is established in the hard/steep turn
    if (elapsed > turnEventSec + 1 && elapsed < rollOutEventSec) {
      minSlantDuringTurnFt = Math.min(minSlantDuringTurnFt, slantFt);
      const opening = prevSlantFt !== null && slantFt > prevSlantFt && slantFt > minSlantDuringTurnFt + 40;
      if (opening && slantFt > 800 && Math.abs(lead.bankDeg ?? 0) > 45) {
        postMissOpenSamples++;
        const torquePct = torqueReadout(two.power)?.pct ?? 0;
        minPostMissTorquePct = Math.min(minPostMissTorquePct, torquePct);
        if (torquePct < 10) postMissIdleSec += STEP_SEC;
        if (two.power?.stage === 'boards' || two.power?.stage === 'idleBoards') postMissBoardsSteps++;
      }
    }
    prevSlantFt = slantFt;
  }

  const endWhere = f.where();
  const endJudgement = judge(f.state.aircraft, { key: endWhere.key === 'echelon' ? 'echelon' : 'fw', side: endWhere.side || 1 });

  return {
    minSlantFt,
    minSeatG,
    maxSeatG,
    minBodyUpG,
    maxAbsBankDeg,
    postMissOpenSamples,
    postMissIdleSec,
    minPostMissTorquePct,
    postMissBoardsSteps,
    trjCaptureSlantFt,
    endWhere,
    endInPosition: endJudgement.inBand,
  };
}

function runFluidTerminate(manoeuvre, waitSec, dir) {
  const fFluid = createFormation({ ships: 2, startIn: 'fw' });
  for (let i = 0; i < Math.round(2 / STEP_SEC); i++) fFluid.step();
  assert.equal(fFluid.change('fluid'), 'started');
  for (let i = 0; i < Math.round(18 / STEP_SEC); i++) fFluid.step();
  assert.equal(fFluid.pressFluid(manoeuvre, dir), 'started');
  let minLeadG = Infinity;
  let maxLeadG = -Infinity;
  for (let i = 0; i < Math.round(waitSec / STEP_SEC); i++) {
    fFluid.step();
    const [lead] = fFluid.state.aircraft;
    minLeadG = Math.min(minLeadG, lead.g ?? 1);
    maxLeadG = Math.max(maxLeadG, lead.g ?? 1);
  }
  assert.equal(fFluid.pressFluid('terminate'), 'started');

  let minTermG = Infinity;
  let maxTermG = -Infinity;
  let maxTermBankDeg = 0;
  const maxTermSteps = Math.round(90 / STEP_SEC); // generous 90 s horizon for Terminate settle
  for (let i = 0; i < maxTermSteps && fFluid.state.fluid; i++) {
    fFluid.step();
    const [lead, two] = fFluid.state.aircraft;
    minLeadG = Math.min(minLeadG, lead.g ?? 1);
    maxLeadG = Math.max(maxLeadG, lead.g ?? 1);
    minTermG = Math.min(minTermG, two.g ?? 1);
    maxTermG = Math.max(maxTermG, two.g ?? 1);
    maxTermBankDeg = Math.max(maxTermBankDeg, Math.abs(two.bankDeg ?? 0));
  }
  assert.equal(fFluid.state.fluid, null, `Fluid Terminate after ${manoeuvre} completed within generous 90 s horizon`);
  assert.ok(minLeadG > 0 && maxLeadG <= 7, `Fluid Lead during ${manoeuvre} keeps positive seat G within 7 G (min ${minLeadG.toFixed(2)} G, max ${maxLeadG.toFixed(2)} G)`);
  assert.ok(minTermG > 0, `Fluid Terminate after ${manoeuvre} keeps positive seat G (min ${minTermG.toFixed(2)} G)`);
  assert.ok(maxTermG <= 7, `Fluid Terminate after ${manoeuvre} stays within 7 G limit (max ${maxTermG.toFixed(2)} G)`);
  assert.ok(maxTermBankDeg <= MAX_TERMINATE_BANK_DEG, `Fluid Terminate after ${manoeuvre} stays upright without random rolls (max bank ${maxTermBankDeg.toFixed(1)}°)`);
}

test('#2 holds positive aircraft-relative seat G, recovers in position after tight turn-ins, flies simultaneous 3D cone moves, captures TRJ near the 200 ft decision point, and terminates Fluid upright', () => {
  for (const key of TIGHT_TURN_KEYS) {
    const r = runDebugScenario(key);
    assert.ok(r.minSlantFt > WINGSPAN_FT, `${key}: closest pass ${r.minSlantFt.toFixed(1)} ft stays clear of collision (${WINGSPAN_FT} ft)`);
    if (key === 'hard4g-into-1000') {
      assert.ok(r.minSlantFt >= 450, `${key}: starting at 1,000 ft stays outside the 500 ft bubble bar a brief kiss (min ${r.minSlantFt.toFixed(1)} ft)`);
    }
    assert.ok(r.minSeatG > 0, `${key}: aircraft-relative seat G stays positive (min ${r.minSeatG.toFixed(2)} G, never negative G)`);
    assert.ok(r.minBodyUpG > 0, `${key}: specific force along aircraft bodyUp stays positive (min ${r.minBodyUpG.toFixed(2)} G)`);
    assert.ok(r.maxSeatG <= 7, `${key}: peak load factor ${r.maxSeatG.toFixed(2)} G stays within T-6A 7 G structural limit`);
    assert.ok(r.maxAbsBankDeg < MAX_OVERBANK_DEG, `${key}: bank ${r.maxAbsBankDeg.toFixed(1)}° reverses over the top without rolling through 180° inverted`);
    assert.ok(r.postMissOpenSamples > 0, `${key}: clears behind Lead and opens onto the reversal`);
    assert.equal(r.postMissIdleSec, 0, `${key}: zero post-miss idle hold once opening behind Lead`);
    assert.ok(r.minPostMissTorquePct >= 90, `${key}: goes to full power once opening behind Lead (min torque ${r.minPostMissTorquePct.toFixed(1)}%)`);
    assert.equal(r.postMissBoardsSteps, 0, `${key}: speed brake retracted once opening behind Lead`);
    assert.ok(r.endInPosition, `${key}: returns IN POSITION in the fighting-wing cone after Lead rolls out`);
  }

  // Simultaneous 3D live click-to-move across Lead's six into the outer cone wedge (+280 ft at 850 ft slant on left side, inside ±0.4 * 850 = ±340 ft)
  const fMove = createFormation({ ships: 2, startIn: 'fw' });
  for (let i = 0; i < Math.round(2 / STEP_SEC); i++) fMove.step();
  const [lead0, two0] = fMove.state.aircraft;
  const startRelX = two0.xFt - lead0.xFt;
  const startRelY = two0.yFt - lead0.yFt;
  const startRelAltFt = (two0.altAboveFt ?? 0) - (lead0.altAboveFt ?? 0);
  assert.equal(fMove.setFwStation({ side: 1, slantFt: 850, sweepDeg: 35, upFt: 280 }), 'started');
  let minMoveG = Infinity;
  let minMoveSlantFt = Infinity;
  let movedBothBy5s = false;
  for (let i = 0; i < Math.round(45 / STEP_SEC); i++) {
    fMove.step();
    const [leadNow, twoNow] = fMove.state.aircraft;
    minMoveG = Math.min(minMoveG, twoNow.g ?? 1);
    minMoveSlantFt = Math.min(minMoveSlantFt, slantOf(leadNow, twoNow));
    if ((i + 1) * STEP_SEC <= 5) {
      const horizMovedFt = Math.hypot((twoNow.xFt - leadNow.xFt) - startRelX, (twoNow.yFt - leadNow.yFt) - startRelY);
      const vertMovedFt = (twoNow.altAboveFt ?? 0) - (leadNow.altAboveFt ?? 0) - startRelAltFt;
      if (horizMovedFt > 50 && vertMovedFt > 50) movedBothBy5s = true;
    }
  }
  const [leadEnd, twoEnd] = fMove.state.aircraft;
  const endRelAltFt = (twoEnd.altAboveFt ?? 0) - (leadEnd.altAboveFt ?? 0);
  const endSlantFt = slantOf(leadEnd, twoEnd);
  assert.ok(movedBothBy5s, 'setFwStation immediately flies horizontally and vertically at the same time');
  assert.ok(minMoveSlantFt >= 480, `cross-side setFwStation routes safely outside Lead's 500 ft bubble (min ${minMoveSlantFt.toFixed(0)} ft)`);
  assert.ok(minMoveG > 0, `setFwStation keeps positive aircraft-relative seat G (min ${minMoveG.toFixed(2)} G)`);
  assert.ok(Math.abs(endRelAltFt - 280) <= POS_MARGIN_FT, `setFwStation reaches +280 ft target within ±100 ft (ended ${endRelAltFt.toFixed(0)} ft)`);
  assert.ok(Math.abs(endSlantFt - 850) <= POS_MARGIN_FT, `setFwStation reaches 850 ft slant within ±100 ft (ended ${endSlantFt.toFixed(0)} ft)`);
  assert.ok(judge(fMove.state.aircraft, { key: 'fw', side: 1 }).inBand, 'setFwStation at +280 ft / 850 ft is IN POSITION inside the ±0.4 x slant elevation wedge');

  // Turning rejoin holds the 30° X-line down to the 200 ft decision point (the owner's ruling, TS-253 as amended; it was 100 ft)
  const trj = runDebugScenario('trj-to-echelon', TRJ_SETTLE_SEC);
  assert.ok(trj.minSlantFt > WINGSPAN_FT, `trj-to-echelon stays clear of collision (min ${trj.minSlantFt.toFixed(1)} ft)`);
  assert.ok(trj.minSeatG > 0 && trj.maxSeatG <= 7, `trj-to-echelon keeps positive seat G within 7 G (${trj.minSeatG.toFixed(2)}..${trj.maxSeatG.toFixed(2)} G)`);
  assert.ok(trj.trjCaptureSlantFt !== null && trj.trjCaptureSlantFt <= 200 + POS_MARGIN_FT, `trj-to-echelon holds X-line down to the 200 ft decision point (+100 ft margin; captured at ${trj.trjCaptureSlantFt?.toFixed(1)} ft)`);
  assert.equal(trj.endWhere.key, 'echelon', 'trj-to-echelon finishes in echelon');
  assert.ok(trj.endInPosition, 'trj-to-echelon finishes IN POSITION');

  // Fluid Manoeuvring -> Terminate from both a level turn and after a vertical loop stays upright with positive seat G
  runFluidTerminate('levelTurn', 10, 1);
  runFluidTerminate('loop', 26, undefined);
});


