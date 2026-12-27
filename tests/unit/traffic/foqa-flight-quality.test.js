// Checks: final turns descend smoothly above the deck in gale crosswinds, left-hand Perch rolls left without right-bank flips, 220 KIAS engine-out zoom pulls up cleanly, lined-up approach/climb-out traffic never auto-breaks out, and custom-design Harvard/Grob Window distances follow their own design.
// Serves: TR-R5, TR-R9, TR-R10, TR-R14, TR-R18 (TR-284).
// Expected values: CYMJ field elevation 1,892 ft MSL (CAP), left-hand 29L circuit (SMM 4.19; <= +2 deg right-bank limit so wings never visibly rock right at Perch), 2 G engine-out zoom pull-up (>= 0.85 G vertical pull above 1 G, <= 7 G physical limit; EFIG p. 408, TR-51), the owner's 11-12 Dec 2026 zero-auto-breakout ruling (TR-284), and M3.F1 design inputs 1.25 NM Harvard / 0.625 NM Grob Window (TR-277).

import test from 'node:test';
import assert from 'node:assert/strict';
import { G_FTPS2, ktToFtps } from '../../../src/core/units.js';
import {
  FIELD_ELEV_FT, THRESHOLD_29L, DEPARTURE_END_29L, RUNWAY_29L_TRUE_HDG_DEG, magneticToTrue,
} from '../../../src/modules/traffic/airfield.js';
import {
  STANDARD_FIELD_TEMP_C, setFieldTemperature, heightFactor, iasToTasKt, windowOf, placeStraightInDescent,
} from '../../../src/modules/traffic/weather.js';
import { BUILT_IN } from '../../../src/modules/traffic/profile.js';
import { patternDesignById } from '../../../src/modules/traffic/pattern-designs.js';
import { vetDesign, GROB_DESIGNS, HARVARD_DESIGNS } from '../../../src/modules/traffic/astra-designs.js';
import { isAstraRoute, placeAstraPoints } from '../../../src/modules/traffic/astra-design.js';
import { isHarvardRoute, placeHarvardPoints } from '../../../src/modules/traffic/harvard-design.js';
import { routePath, simRouteOptions } from '../../../src/modules/traffic/route.js';
import { flyPfl } from '../../../src/modules/traffic/pfl-flight.js';
import { createSim } from '../../../src/modules/traffic/sim.js';
import { freeze, decide } from '../../../src/modules/traffic/deconflict.js';

const MOOSE_JAW = BUILT_IN[0].profile;
const RWY_LEN = Math.hypot(DEPARTURE_END_29L.x - THRESHOLD_29L.x, DEPARTURE_END_29L.y - THRESHOLD_29L.y);
const RWY_OUT_UX = (THRESHOLD_29L.x - DEPARTURE_END_29L.x) / RWY_LEN;
const RWY_OUT_UY = (THRESHOLD_29L.y - DEPARTURE_END_29L.y) / RWY_LEN;

test('circuit aircraft stay above the deck and roll smoothly through final turn, zoom cleanly on a 220 kt engine failure, never auto-break out on final or climb-out, and honour moved Harvard and Grob Windows', () => {
  try {
    setFieldTemperature(STANDARD_FIELD_TEMP_C);

    // 1. A1 on 320 deg M / 42 kt (starting on Initial as in live Busy circuit) stays above CYMJ ground and descends smoothly through final turn.
    const galeSetup = structuredClone(MOOSE_JAW);
    galeSetup.aircraft = [{ id: 'A1', type: 'CT-156', routeId: 'PAT1', startIndex: 8, startsAtSec: 0 }];
    galeSetup.windFromDeg = magneticToTrue(320);
    galeSetup.windKt = 42;
    galeSetup.deconflict = false;
    placeStraightInDescent(galeSetup.routes);
    placeAstraPoints(galeSetup.routes);
    const galeSim = createSim(galeSetup, { seed: 1, headless: true });
    const a1FinalTurnVz = [];
    for (let t = 0.25; t <= 220; t += 0.25) {
      galeSim.stepTo(t);
      const a1 = galeSim.state().aircraft.find((a) => a.id === 'A1');
      if (!a1 || !a1.active) continue;
      assert.ok(a1.alt >= FIELD_ELEV_FT - 0.5, `A1 dropped below CYMJ deck (${a1.alt.toFixed(1)} ft < ${FIELD_ELEV_FT} ft) at t=${t}s`);
      assert.ok((a1.g ?? 1) <= 7.0, `A1 exceeded 7 G physical limit (${a1.g} G)`);
      if (a1.phase === 'final_turn' && Number.isFinite(a1.climbFtps)) {
        assert.ok(a1.climbFtps <= 3.0, `A1 pitched into an uncommanded climb (+${(a1.climbFtps * 60).toFixed(0)} fpm) during final turn`);
        a1FinalTurnVz.push(a1.climbFtps);
      }
    }
    assert.ok(a1FinalTurnVz.length > 10, 'A1 should fly through final_turn in 320M/42 kt wind');
    let vzExtrema = 0, trend = 0, anchor = a1FinalTurnVz[0], ext = a1FinalTurnVz[0];
    for (let i = 1; i < a1FinalTurnVz.length; i++) {
      const v = a1FinalTurnVz[i];
      if (trend === 0) {
        if (v - anchor > 1.0) { trend = 1; ext = v; }
        else if (anchor - v > 1.0) { trend = -1; ext = v; }
      } else if (trend === 1) {
        if (v > ext) ext = v;
        else if (ext - v > 1.0) { vzExtrema++; trend = -1; ext = v; }
      } else {
        if (v < ext) ext = v;
        else if (v - ext > 1.0) { vzExtrema++; trend = 1; ext = v; }
      }
    }
    assert.ok(vzExtrema <= 2, `A1 porpoised on 320M/42 kt final turn (${vzExtrema} vertical-speed extrema, expected <= 2)`);

    // 2. Left-hand PAT1 rolls left (never visibly right) approaching Perch and through final turn on default 260M / 15 kt.
    const defSetup = structuredClone(MOOSE_JAW);
    defSetup.windFromDeg = magneticToTrue(260);
    defSetup.windKt = 15;
    const defPat1 = defSetup.routes.find(isHarvardRoute);
    const defPts = routePath(defPat1, Object.freeze({ ...simRouteOptions(defSetup), frozenRoutes: true })).points;
    const perchIdx = defPts.findIndex((p) => p.phase === 'final_turn');
    assert.ok(perchIdx > 0, 'PAT1 path must reach final_turn');
    const perchPt = defPts[perchIdx];
    for (const p of defPts) {
      const nearPerch = p.phase === 'downwind' && Math.hypot(p.x - perchPt.x, p.y - perchPt.y) <= 1800;
      if (nearPerch || p.phase === 'final_turn') {
        assert.ok((p.bankDeg ?? 0) <= 2.0, `Left-hand PAT1 flipped right (+${p.bankDeg} deg bank) at ${p.phase}`);
      }
    }

    // 3. 220 KIAS engine-out PFL zoom pulls >= 0.85 G vertical pull acceleration above 1 G (TR-51 2 G zoom, not 0.5 G clamped).
    const initPt = defPat1.points[9];
    const pfl = flyPfl(
      { x: initPt.x, y: initPt.y, alt: 3500, kias: 220, headingDeg: RUNWAY_29L_TRUE_HDG_DEG },
      { windFromDeg: magneticToTrue(260), windKt: 15 },
    );
    const zPts = pfl.points.filter((p) => p.phase === 'pfl_zoom' || p.segmentType === 'zoom');
    const wTrue = magneticToTrue(260);
    const wRad = ((wTrue + 180) % 360) * Math.PI / 180;
    const wx = ktToFtps(15) * Math.sin(wRad), wy = ktToFtps(15) * Math.cos(wRad);
    const zSamples = [];
    let tAcc = 0;
    for (let i = 1; i < zPts.length; i++) {
      const a = zPts[i - 1], b = zPts[i];
      const dxy = Math.hypot(b.x - a.x, b.y - a.y);
      if (dxy < 5) continue;
      const midAlt = 0.5 * (a.alt + b.alt);
      const tas = ktToFtps(iasToTasKt(0.5 * ((a.kias ?? a.kt) + (b.kias ?? b.kt)), midAlt));
      const hRad = ((b.headingDeg ?? RUNWAY_29L_TRUE_HDG_DEG) * Math.PI) / 180;
      const gs = Math.max(20, Math.hypot(tas * Math.sin(hRad) + wx, tas * Math.cos(hRad) + wy));
      const dt = dxy / gs;
      if (dt < 0.15) continue;
      zSamples.push({ tMid: tAcc + 0.5 * dt, vzTrue: ((b.alt - a.alt) * heightFactor(midAlt)) / dt, g: b.g ?? 1 });
      tAcc += dt;
    }
    let maxVertPullG = 0;
    for (let i = 1; i < zSamples.length; i++) {
      const dt = zSamples[i].tMid - zSamples[i - 1].tMid;
      if (dt > 0.1) maxVertPullG = Math.max(maxVertPullG, (zSamples[i].vzTrue - zSamples[i - 1].vzTrue) / dt / G_FTPS2);
      if (Number.isFinite(zSamples[i].g)) {
        assert.ok(zSamples[i].g <= 7.0, `PFL zoom exceeded 7 G physical limit (${zSamples[i].g} G)`);
        maxVertPullG = Math.max(maxVertPullG, zSamples[i].g - 1);
      }
    }
    assert.ok(maxVertPullG >= 0.85, `220 kt PFL zoom vertical pull clamped at ${maxVertPullG.toFixed(2)} G (expected >= 0.85 G)`);

    // 4. Lined-up straight-in / final / climb-out aircraft never auto-break out against right-of-way traffic.
    const limits = { latFt: 200, vertFt: 200, cautionLatFt: 500, cautionVertFt: 500 };
    const rwyRad = (RUNWAY_29L_TRUE_HDG_DEG * Math.PI) / 180;
    for (const [phase, x, y, alt] of [
      ['straight_in', THRESHOLD_29L.x + RWY_OUT_UX * 7500, THRESHOLD_29L.y + RWY_OUT_UY * 7500, 2300],
      ['final', THRESHOLD_29L.x + RWY_OUT_UX * 3000, THRESHOLD_29L.y + RWY_OUT_UY * 3000, 2060],
      ['climb_out', DEPARTURE_END_29L.x - RWY_OUT_UX * 3500, DEPARTURE_END_29L.y - RWY_OUT_UY * 3500, 2900],
    ]) {
      const actor = {
        id: 'ACT', type: 'CT-156', routeId: 'PAT1', active: true, status: 'flying',
        x, y, alt, iasKt: 130, gsKt: 130, pathGsKt: 130,
        headingDeg: RUNWAY_29L_TRUE_HDG_DEG, trackDeg: RUNWAY_29L_TRUE_HDG_DEG, climbFtps: 0, phase,
      };
      const holder = {
        id: 'PFL1', type: 'CT-156', routeId: 'PAT1', active: true, status: 'flying',
        x: x + Math.sin(rwyRad) * 900, y: y + Math.cos(rwyRad) * 900, alt: alt + 20,
        iasKt: 120, gsKt: 120, pathGsKt: 120,
        headingDeg: (RUNWAY_29L_TRUE_HDG_DEG + 180) % 360, trackDeg: (RUNWAY_29L_TRUE_HDG_DEG + 180) % 360,
        climbFtps: -15, phase: 'pfl', engineFailed: true, flown: { kind: 'pfl', route: { id: 'PFL_FLOWN', points: [] } },
      };
      const moves = decide(freeze([actor, holder], () => null, () => defPat1, () => defPat1), limits);
      for (const m of moves) {
        if (m.id === 'ACT') {
          assert.ok(
            m.move !== 'breakout' && m.move !== 'flinch' && m.move !== 'climb_breakout',
            `Lined-up '${phase}' aircraft received forbidden auto-breakout move '${m.move}'`,
          );
        }
      }
    }

    // 5. M3.F1 concentric-split Harvard (1.25 NM) and Grob (0.625 NM, including PAT_ASTRA:SI) Window distances match design.
    const m3f1 = patternDesignById('design:m3-f1');
    assert.ok(m3f1, 'design:m3-f1 preset must exist');
    const splitSetup = structuredClone(MOOSE_JAW);
    const gRoute = splitSetup.routes.find(isAstraRoute);
    const hRoute = splitSetup.routes.find(isHarvardRoute);
    gRoute.design = vetDesign(m3f1.astraDesign, m3f1.shortLabel, GROB_DESIGNS).design;
    hRoute.design = vetDesign(m3f1.harvardDesign, m3f1.shortLabel, HARVARD_DESIGNS).design;
    placeHarvardPoints(splitSetup.routes);
    placeStraightInDescent(splitSetup.routes);
    placeAstraPoints(splitSetup.routes);
    const splitSim = createSim(splitSetup, { seed: 1, headless: true });
    const gSiRoute = splitSim.astraStraightInRoute('PAT_ASTRA');

    assert.ok(Math.abs(windowOf(hRoute).windowNm - 1.25) < 0.02, `M3.F1 Harvard Window=${windowOf(hRoute).windowNm} NM (expected 1.25 NM)`);
    assert.ok(Math.abs(windowOf(gRoute).windowNm - 0.625) < 0.02, `M3.F1 Grob Window=${windowOf(gRoute).windowNm} NM (expected 0.625 NM)`);
    assert.ok(Math.abs(windowOf(gSiRoute).windowNm - 0.625) < 0.02, `M3.F1 Grob SI Window=${windowOf(gSiRoute).windowNm} NM (expected 0.625 NM)`);
  } finally {
    setFieldTemperature(STANDARD_FIELD_TEMP_C);
  }
});
