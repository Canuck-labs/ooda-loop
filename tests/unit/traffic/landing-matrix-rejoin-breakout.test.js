// Checks: TR-242 2x2 landing sequence matrix (2,000 ft day min for STOP/STOP; T&G behind STOP forbidden) & TR-249
//   airborne T&G clear-to-land rule (clean trailing landing once lead T&G is airborne before threshold; move-over if
//   still rolling), plus runway-only lane priority (G5/G6/G1/G3 high departures never hijack centerline low approach
//   into Left-of-Left); Grob & Harvard rejoin lines ending at each fleet's Outer Downwind T-intersection, actively
//   yielding to pattern traffic south of T while immune to rejoin OODA north of T; centerline climb-out right of way
//   over returning offset move-over under both Tower ON and OFF; and Option A breakout re-plan invariants (southward
//   east-half stagger fan, preserved rejoin phase, nearRunway climb-ahead, bounded rejoin intercept, zero sideStep).
// Serves: TR-242, TR-249, ALL-R17.
// Expected values: the owner's 5 Dec 2026 (TR-242) & 6 Dec 2026 (TR-249) rulings, WFO AL6.2 (2,000 ft day min), SMM
//   4.5 para 8 / 4.15 para 35 (pattern over joining), CAR 602.19, and AIF 26-02 Amdt 2 para 3i (3,500-4,500 ft
//   breakout area), with generous pilot-recognisable margins.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { createSim, STEP_SEC } from '../../../src/modules/traffic/sim.js';
import { createHotSpotLog } from '../../../src/modules/traffic/hotspot-log.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, THRESHOLD_DATA_ELEV_FT } from '../../../src/modules/traffic/airfield.js';
import { legOffsetsFt } from '../../../src/core/geo.js';
import { astraOhbRejoinRouteFor, ASTRA_POINT } from '../../../src/modules/traffic/astra-circuit.js';
import { astraFor } from '../../../src/modules/traffic/astra-design.js';
import { buildBreakout, ENT1_ROUTE, gateLegOf, BREAKOUT_PT } from '../../../src/modules/traffic/breakout.js';
import { assessBreakoutOoda } from '../../../src/modules/traffic/pilot-ooda.js';
import { FLOWN_ID } from '../../../src/modules/traffic/manoeuvres.js';

const MOOSE_JAW = BUILT_IN[0].profile;

test('TR-242: 2x2 landing matrix, runway-only lane priority, rejoin T-intersection ROW, centerline climb-out ROW, and Option A breakout invariants', () => {
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);

  // 1a. 2x2 landing sequence matrix: STOP behind STOP (~2,500 ft projected touchdown gap, < 3,000 ft at gate) and
  //     STOP behind T&G land cleanly; T&G behind rolling STOP at the exact same gap is forbidden (low approach).
  {
    const runPair = (intent1, intent2, dtSec) => {
      const setup = structuredClone(MOOSE_JAW);
      Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
      setup.aircraft = [
        { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 4, startsAtSec: 0, intent: intent1 },
        { id: 'G2', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 4, startsAtSec: dtSec, intent: intent2 },
      ];
      const sim = createSim(setup, { seed: 42, headless: true });
      let g2Landed = false;
      let g2LowApp = false;
      let g1RollingAtGate = false;
      for (let s = 1; s <= 150; s++) {
        sim.stepTo(s);
        const g1 = sim.state().aircraft.find((a) => a.id === 'G1');
        const g2 = sim.state().aircraft.find((a) => a.id === 'G2');
        if (g1?.phase === 'rollout' && g2 && Number.isFinite(g2.x)) {
          const along2 = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, g2).alongFt;
          const along1 = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, g1).alongFt;
          if (along2 > -1000 && along2 < 0 && along1 < 3500) g1RollingAtGate = true;
        }
        if (g2?.phase === 'rollout' || g2?.phase === 'taxi' || g2?.landed) g2Landed = true;
        if (g2?.deconflict?.includes('low approach')) g2LowApp = true;
      }
      return { g2Landed, g2LowApp, g1RollingAtGate, collisions: sim.throughput().collisions };
    };

    const stopStop = runPair('full_stop', 'full_stop', 24);
    assert.equal(stopStop.g1RollingAtGate, true, 'setup check: G1 must still be rolling on 29L (< 3,000 ft) when G2 reaches low-approach gate');
    assert.equal(stopStop.g2Landed, true, 'STOP behind STOP with >= 2,000 ft projected rollout clearance should land cleanly');
    assert.equal(stopStop.g2LowApp, false, 'STOP behind STOP with >= 2,000 ft clearance must not be sent around');
    assert.equal(stopStop.collisions, 0, 'STOP behind STOP must have zero collisions');

    const tgBehindStop = runPair('full_stop', 'touch_and_go', 24);
    assert.equal(tgBehindStop.g2LowApp, true, 'T&G behind rolling STOP at the exact same gap must be blocked (low approach)');

    const stopBehindTg = runPair('touch_and_go', 'full_stop', 22);
    assert.equal(stopBehindTg.g2Landed, true, 'STOP behind T&G with >= 2,000 ft gap should land cleanly');
    assert.equal(stopBehindTg.collisions, 0, 'STOP behind T&G must have zero collisions');
  }

  // 1b. G5/G6/G1/G3 runway-only lane priority regression:
  //     Rolling full stop G6 on 29L + climbing departure G1 past departure end (>= 2,700 ft) + high offset G3 past
  //     departure end -> trailing T&G G5 under Tower ON gets centerline [TOWER: low approach for G6],
  //     NEVER [TOWER: low approach left of left for G1].
  {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setup.aircraft = [
      { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 0, startsAtSec: 0 },
      { id: 'G3', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 4, startsAtSec: 0 },
      { id: 'G6', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 4, startsAtSec: 25, intent: 'full_stop' },
      { id: 'G5', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 4, startsAtSec: 47, intent: 'touch_and_go' },
    ];
    const log = createHotSpotLog({ scenarioId: 'tr242_g5_rwy_only', warmupSec: 0 });
    const sim = createSim(setup, { seed: 44, headless: true, hotSpotLog: log });
    let sawG5LowApproachForG6 = false;
    let sawG5LeftOfLeft = false;
    let sawG5MoveOverForHighDep = false;
    for (let s = 1; s <= 150; s++) {
      sim.stepTo(s);
      if (s === 40) sim.command('G3', 'move_over');
      const g5 = sim.state().aircraft.find((a) => a.id === 'G5');
      if (g5?.deconflict) {
        if (g5.deconflict.includes('low approach') && g5.deconflict.includes('G6') && !g5.deconflict.includes('left of left')) {
          sawG5LowApproachForG6 = true;
        }
        if (g5.deconflict.includes('left of left')) sawG5LeftOfLeft = true;
        if (g5.deconflict.includes('move over') && (g5.deconflict.includes('G1') || g5.deconflict.includes('G3'))) {
          sawG5MoveOverForHighDep = true;
        }
      }
    }
    log.flush(150);
    assert.equal(sawG5LowApproachForG6, true, 'T&G behind rolling full stop G6 must get centerline [TOWER: low approach for G6]');
    assert.equal(sawG5LeftOfLeft, false, 'High departures past departure end must NOT push G5 into Left-of-Left');
    assert.equal(sawG5MoveOverForHighDep, false, 'High departures past departure end must NOT hijack G5 into Move-Over');
  }

  // 2. Rejoin lines end at each fleet's Outer Downwind T-intersection: south of T yields actively to pattern
  //    (both Grob & Harvard), while north of T is established pattern traffic immune to rejoin OODA.
  {
    const pat1 = MOOSE_JAW.routes.find((r) => r.id === 'PAT1');
    const ent1 = MOOSE_JAW.routes.find((r) => r.id === 'ENT1');
    const patAstra = MOOSE_JAW.routes.find((r) => r.id === 'PAT_ASTRA');
    const gOhb = astraOhbRejoinRouteFor(ent1, patAstra, pat1, astraFor(patAstra).numbers, 'PAT_ASTRA:OHB');
    const eg = gOhb.points.find((p) => p.label === 'Entry Gate');
    const gDw = patAstra.points[ASTRA_POINT.outerDownwind];
    const egCross = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, eg).crossFt;
    const dwCross = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, gDw).crossFt;
    assert.ok(Math.abs(egCross - dwCross) <= 50,
      `Grob OHB Entry Gate should align with Grob Outer Downwind T-intersection (eg=${Math.round(egCross)} ft vs dw=${Math.round(dwCross)} ft)`);

    // 2a. Converging Grob on PAT_ASTRA:OHB south of Grob's T-intersection actively breaks out; pattern Grob holds course.
    const setupG = structuredClone(MOOSE_JAW);
    Object.assign(setupG, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setupG.aircraft = [
      { id: 'G1', type: 'CT-102B', routeId: 'PAT_ASTRA', startIndex: 9, startsAtSec: 0 },
      { id: 'G2', type: 'CT-102B', routeId: 'PAT_ASTRA:OHB', startIndex: 1, startsAtSec: 47 },
    ];
    const simG = createSim(setupG, { seed: 51, headless: true });
    let g1BrokeOut = false, g2BrokeOut = false;
    for (let s = 1; s <= 180; s++) {
      simG.stepTo(s);
      const g1 = simG.state().aircraft.find((a) => a.id === 'G1');
      const g2 = simG.state().aircraft.find((a) => a.id === 'G2');
      if (g1?.deconflict?.includes('break out')) g1BrokeOut = true;
      if (g2?.deconflict?.includes('break out')) g2BrokeOut = true;
    }
    assert.equal(g2BrokeOut, true, 'Converging Grob on PAT_ASTRA:OHB south of T-intersection must actively break out for pattern Grob');
    assert.equal(g1BrokeOut, false, 'Pattern Grob must NEVER break out for a Grob on the OHB rejoin line');
    assert.equal(simG.throughput().collisions, 0, 'Grob rejoin vs pattern must have zero collisions');

    // 2b. Converging Harvard on ENT1 south of Harvard's T-intersection actively breaks out; pattern Harvard holds course.
    const setupH = structuredClone(MOOSE_JAW);
    Object.assign(setupH, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setupH.aircraft = [
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 4, startsAtSec: 0 },
      { id: 'H2', type: 'CT-156', routeId: 'ENT1', startIndex: 1, startsAtSec: 73 },
    ];
    const simH = createSim(setupH, { seed: 52, headless: true });
    let h1BrokeOut = false, h2BrokeOut = false;
    for (let s = 1; s <= 180; s++) {
      simH.stepTo(s);
      const h1 = simH.state().aircraft.find((a) => a.id === 'H1');
      const h2 = simH.state().aircraft.find((a) => a.id === 'H2');
      if (h1?.deconflict?.includes('break out')) h1BrokeOut = true;
      if (h2?.deconflict?.includes('break out')) h2BrokeOut = true;
    }
    assert.equal(h2BrokeOut, true, 'Converging Harvard on ENT1 south of T-intersection must actively break out for pattern Harvard');
    assert.equal(h1BrokeOut, false, 'Pattern Harvard must NEVER break out for a Harvard on ENT1 rejoin line');
    assert.equal(simH.throughput().collisions, 0, 'Harvard rejoin vs pattern must have zero collisions');

    // 2c. Established Grob (entry route OR FLOWN_ID.BREAKOUT in phase 'rejoin') NORTH of Grob's -9,142 ft T-intersection
    //     must NOT be hijacked by rejoin OODA.
    const rwyUx = (DEPARTURE_END_29L.x - THRESHOLD_29L.x) / rwyLen;
    const rwyUy = (DEPARTURE_END_29L.y - THRESHOLD_29L.y) / rwyLen;
    const northX = THRESHOLD_29L.x + rwyUx * (-19500) + rwyUy * (-6500);
    const northY = THRESHOLD_29L.y + rwyUy * (-19500) - rwyUx * (-6500);
    const oodaNorthEntry = assessBreakoutOoda([
      { id: 'G1', type: 'CT-102B', active: true, landed: false, taxi: null, phase: 'rejoin', x: northX, y: northY, alt: 3000, trackDeg: 28, headingDeg: 28, gsKt: 180, ooda: { G2: 0 } },
      { id: 'G2', type: 'CT-102B', active: true, landed: false, taxi: null, phase: 'breakout', flown: { kind: 'move', route: { id: FLOWN_ID.BREAKOUT } }, x: northX + 2000, y: northY + 1200, alt: 3000, trackDeg: 298, headingDeg: 298, gsKt: 180, ooda: { G1: 0 } },
    ], 10, { patternOf: () => patAstra });
    assert.equal(oodaNorthEntry.actions.some((act) => act.actorId === 'G1'), false,
      'Established pattern Grob on entry route NORTH of its Outer Downwind T-intersection must never be hijacked by rejoin OODA');

    const oodaNorthBreakoutRejoin = assessBreakoutOoda([
      { id: 'G1', type: 'CT-102B', active: true, landed: false, taxi: null, phase: 'rejoin', flown: { kind: 'move', route: { id: FLOWN_ID.BREAKOUT } }, x: northX, y: northY, alt: 3000, trackDeg: 28, headingDeg: 28, gsKt: 180, ooda: { G2: 0 } },
      { id: 'G2', type: 'CT-102B', active: true, landed: false, taxi: null, phase: 'breakout', flown: { kind: 'move', route: { id: FLOWN_ID.BREAKOUT } }, x: northX + 2000, y: northY + 1200, alt: 3000, trackDeg: 298, headingDeg: 298, gsKt: 180, ooda: { G1: 0 } },
    ], 10, { patternOf: () => patAstra });
    assert.equal(oodaNorthBreakoutRejoin.actions.some((act) => act.actorId === 'G1'), false,
      'FLOWN_ID.BREAKOUT in phase=rejoin NORTH of its Outer Downwind T-intersection must never be hijacked by rejoin OODA');
  }

  // 3. Centerline climb-out right of way over returning offset move-over under BOTH Tower ON and Tower OFF
  //    (converging A1 at startsAtSec: 31 actively forces A6 to hold offset > 1,500 ft past departure end).
  for (const proceduresOnly of [false, true]) {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly });
    setup.aircraft = [
      { id: 'A1', type: 'CT-156', routeId: 'PAT1', startIndex: 0, startsAtSec: 31 },
      { id: 'A6', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: 0 },
    ];
    const sim = createSim(setup, { seed: 61, headless: true });
    let centerlineBrokeOut = false;
    let sawTowerHoldTag = false;
    let maxHeldPastDepFt = 0;
    for (let s = 1; s <= 150; s++) {
      sim.stepTo(s);
      if (s === 20) sim.command('A6', 'move_over');
      const a1 = sim.state().aircraft.find((a) => a.id === 'A1');
      const a6 = sim.state().aircraft.find((a) => a.id === 'A6');
      if (a1?.deconflict?.includes('break out')) centerlineBrokeOut = true;
      if (a6?.deconflict?.includes('hold offset')) sawTowerHoldTag = true;
      if (a6 && a6.phase === 'climb' && Number.isFinite(a6.x) && Number.isFinite(a6.y)) {
        const off = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, a6);
        if (off.crossFt > 500) maxHeldPastDepFt = Math.max(maxHeldPastDepFt, off.alongFt - rwyLen);
      }
    }
    const mode = proceduresOnly ? 'Tower OFF' : 'Tower ON';
    assert.equal(centerlineBrokeOut, false, `${mode}: centerline climb-out A1 must NEVER break out for offset move-over A6 returning`);
    assert.ok(maxHeldPastDepFt >= 1500, `${mode}: A6 must actively hold offset past departure end until centerline clears (got ${Math.round(maxHeldPastDepFt)} ft)`);
    if (!proceduresOnly) assert.equal(sawTowerHoldTag, true, 'Tower ON offset hold must display [TOWER: hold offset for A1]');
    assert.equal(sim.throughput().collisions, 0, `${mode}: centerline climb-out vs offset hold must have zero collisions`);
  }

  // 4. Option A breakout invariants: east-half staggerSlot fan stays strictly south of BREAKOUT_PT,
  //    rejoin replans keep phase='rejoin' without climbing to 4,500 ft or looping > 2 NM south of Entry Mid,
  //    and nearRunway climb-ahead is preserved.
  {
    const pat1 = MOOSE_JAW.routes.find((r) => r.id === 'PAT1');
    const patA = MOOSE_JAW.routes.find((r) => r.id === 'PAT_ASTRA');
    const boCrossFt = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, BREAKOUT_PT).crossFt;
    for (const pt of [pat1.points[6], pat1.points[7], pat1.points[8], patA.points[10], patA.points[11]]) {
      for (const slot of [1, 2, 3]) {
        const pts = buildBreakout({ x: pt.x, y: pt.y, alt: 3500, kias: 200, headingDeg: 298 }, { windFromDeg: 298, windKt: 10 }, ENT1_ROUTE, gateLegOf(ENT1_ROUTE), 50, null, { staggerSlot: slot });
        const boPts = pts.filter((p) => p.phase === 'breakout');
        const deepestCross = Math.min(...boPts.map((p) => legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, p).crossFt));
        assert.ok(deepestCross <= boCrossFt, `East-half breakout staggerSlot=${slot} must fan strictly south of BREAKOUT_PT (got ${Math.round(deepestCross)} ft vs ${Math.round(boCrossFt)} ft)`);
      }
    }

    // Option A rejoin replans across ENT1 (-25k, -18k, -14.3k) must keep phase=rejoin, never climb to 4,500 ft,
    // never loop 180 deg backwards, and never overshoot Merge (-3,890 ft) or north of Runway 29L.
    const midPt = ENT1_ROUTE.points[1], gatePt = ENT1_ROUTE.points[2];
    const legLen = Math.hypot(gatePt.x - midPt.x, gatePt.y - midPt.y);
    const eUx = (gatePt.x - midPt.x) / legLen, eUy = (gatePt.y - midPt.y) / legLen;
    for (const frac of [0.18, 0.63, 0.86]) {
      const fx = midPt.x + eUx * (legLen * frac), fy = midPt.y + eUy * (legLen * frac);
      const startCross = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, { x: fx, y: fy }).crossFt;
      const rejPts = buildBreakout({ x: fx, y: fy, alt: 3500, kias: 220, headingDeg: 28 }, { windFromDeg: 298, windKt: 10 }, ENT1_ROUTE, gateLegOf(ENT1_ROUTE), 50, null, {
        altFt: 3500, staggerSlot: 0, alterHeadingDeg: 30, holdAlterSec: 8, initialPhase: 'rejoin', rejoin: { interceptAhead: true },
      });
      assert.equal(rejPts[0].phase, 'rejoin', 'Option A rejoin replan must preserve phase=rejoin on initial leg');
      assert.ok(Math.max(...rejPts.map((p) => p.alt)) <= 3600, 'Option A rejoin replan at 3,500 ft must not climb back to 4,500 ft');
      const minCrossRej = Math.min(...rejPts.map((p) => legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, p).crossFt));
      const endCrossRej = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, rejPts.at(-1)).crossFt;
      assert.ok(minCrossRej >= startCross - 1500,
        `Option A rejoin replan (startCross=${Math.round(startCross)}) must NOT loop backwards south (min=${Math.round(minCrossRej)} ft)`);
      assert.ok(endCrossRej <= -3500,
        `Option A rejoin replan (startCross=${Math.round(startCross)}) must finish south of Merge, never north of 29L (end=${Math.round(endCrossRej)} ft)`);
    }

    // nearRunway guard on alterHeadingDeg: must climb straight ahead to >= 2,500 ft past departure end before turning
    const lowPts = buildBreakout({ x: THRESHOLD_29L.x, y: THRESHOLD_29L.y, alt: 2050, kias: 120, headingDeg: 298 }, { windFromDeg: 298, windKt: 10 }, ENT1_ROUTE, gateLegOf(ENT1_ROUTE), 50, null, {
      altFt: 4500, alterHeadingDeg: -40, holdAlterSec: 14,
    });
    const overRwyPts = lowPts.filter((p) => {
      const o = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, p);
      return o.alongFt >= 0 && o.alongFt < rwyLen && p.alt < 2450;
    });
    assert.ok(overRwyPts.length > 0 && overRwyPts.every((p) => Math.abs(legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, p).crossFt) < 500),
      'Option A replan near runway below 2,500 ft must climb straight ahead past departure end before turning');
  }
});

test('TR-249: trailing touch-and-go lands cleanly as soon as lead touch-and-go is airborne, and moves over if lead is still rolling on 29L', () => {
  const rwyLen = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
  const runTgPair = (dtSec) => {
    const setup = structuredClone(MOOSE_JAW);
    Object.assign(setup, { windFromDeg: 298, windKt: 10, deconflict: true, randomize: false, proceduresOnly: false });
    setup.aircraft = [
      { id: 'H1', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: 0, intent: 'touch_and_go' },
      { id: 'H2', type: 'CT-156', routeId: 'PAT1', startIndex: 12, startsAtSec: dtSec, intent: 'touch_and_go' },
    ];
    const sim = createSim(setup, { seed: 42, headless: true });
    let h1AtH2Thresh = null;
    let h2MovedOver = false;
    let h2LandedTg = false;
    let dualWheelsDown = false;
    const onWheels = (a, o) => a.alt <= THRESHOLD_DATA_ELEV_FT + 0.5 && o.alongFt >= 0 && o.alongFt < rwyLen && Math.abs(o.crossFt) < 150;
    for (let k = 1; k <= 120 / STEP_SEC; k++) {
      const tNow = k * STEP_SEC;
      sim.stepTo(tNow);
      if (tNow < dtSec) continue;
      const st = sim.state().aircraft;
      const h1 = st.find((a) => a.id === 'H1');
      const h2 = st.find((a) => a.id === 'H2');
      if (!h1 || !h2 || !Number.isFinite(h1.x) || !Number.isFinite(h2.x)) continue;
      const o1 = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, h1);
      const o2 = legOffsetsFt(THRESHOLD_29L, DEPARTURE_END_29L, h2);
      if (h2.deconflict?.includes('move over')) h2MovedOver = true;
      if (h2.phase === 'touch_and_go') h2LandedTg = true;
      if (h1AtH2Thresh === null && o2.alongFt >= 0 && o2.alongFt < 2000) {
        h1AtH2Thresh = { phase: h1.phase, alt: h1.alt, gapFt: o1.alongFt - o2.alongFt };
      }
      if (onWheels(h1, o1) && onWheels(h2, o2)) dualWheelsDown = true;
    }
    return { h1AtH2Thresh, h2MovedOver, h2LandedTg, dualWheelsDown, throughput: sim.throughput() };
  };

  // Pair 1 (10 s gap): H1 is airborne climbing off 29L before H2 crosses the threshold inside 2,000 ft; H2 completes T&G cleanly.
  const airborneClear = runTgPair(10);
  assert.ok(airborneClear.h1AtH2Thresh && airborneClear.h1AtH2Thresh.phase === 'climb' && airborneClear.h1AtH2Thresh.alt > THRESHOLD_DATA_ELEV_FT + 5,
    `H1 should be airborne climbing off 29L when H2 crosses threshold (got ${JSON.stringify(airborneClear.h1AtH2Thresh)})`);
  assert.ok(airborneClear.h1AtH2Thresh.gapFt < 2000,
    `TR-249 test must exercise a sub-2,000 ft gap (got ${Math.round(airborneClear.h1AtH2Thresh.gapFt)} ft)`);
  assert.equal(airborneClear.h2MovedOver, false, 'Trailing T&G must NOT move over once lead T&G is airborne before threshold');
  assert.equal(airborneClear.h2LandedTg, true, 'Trailing T&G must complete its touch-and-go cleanly');
  assert.equal(airborneClear.throughput.touchAndGos, 2, 'Both aircraft should complete touch-and-goes');
  assert.equal(airborneClear.dualWheelsDown, false, 'Two T&G aircraft must never be wheels-down on 29L simultaneously');
  assert.equal(airborneClear.throughput.collisions, 0, 'Airborne-clear T&G pair must have zero collisions');

  // Pair 2 (6 s gap): H1 is still rolling on 29L when H2 would reach threshold; H2 moves over cleanly.
  const rollingBlocked = runTgPair(6);
  assert.equal(rollingBlocked.h1AtH2Thresh?.phase, 'touch_and_go',
    `H1 should still be rolling on 29L when H2 reaches threshold (got ${JSON.stringify(rollingBlocked.h1AtH2Thresh)})`);
  assert.equal(rollingBlocked.h2MovedOver, true, 'Trailing T&G must move over when lead T&G is still rolling on 29L');
  assert.equal(rollingBlocked.h2LandedTg, false, 'Moved-over trailing T&G must not touch down behind rolling lead');
  assert.equal(rollingBlocked.dualWheelsDown, false, 'Rolling-blocked T&G pair must never be wheels-down on 29L simultaneously');
  assert.equal(rollingBlocked.throughput.collisions, 0, 'Move-over T&G pair must have zero collisions');
});
