// Checks: pilot-observable CT-156 PFL handling and SMM Ch 13 fidelity (Traffic spec 4.5, TR-238): smooth bank around
//   the wind-shifted PFL circle with no wing rocking in crosswinds, no frame-1 S-turn whip on an Area PFL spawn, SMM
//   45° bank limit at/below the 2,100 ft gate with wings level crossing the threshold, wind-shifted High Key at >= 15 kt,
//   Practice High Key going around instead of ejecting when unable, and honest Low Key ejection when physically short.
// Serves: TR-R14, TR-R30, TR-R31, TR-214, TR-215, TR-238.
// Expected values: SMM 13.6-13.14 (5,000 / 3,700 / 3,000 ft keys, 45° max bank at/below 2,100 ft, wings level before
//   threshold), EFIG p.406 & p.410 (upwind High Key shift in wind), the owner's 3 Dec 2026 PFL rulings (TR-214, TR-215,
//   TR-238), and shared margins (±5° bank/track, ±100 ft altitude/distance, the design notes).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createSim, STEP_SEC } from '../../../src/modules/traffic/sim.js';
import { flyPfl, pflGeometry } from '../../../src/modules/traffic/pfl.js';
import { highKeyPointForWind, HIGH_KEY_PT } from '../../../src/modules/traffic/high-key.js';
import { THRESHOLD_29L, DEPARTURE_END_29L, RUNWAY_29L_HDG_DEG, FIELD_ELEV_FT } from '../../../src/modules/traffic/airfield.js';

const MOOSE_JAW = JSON.parse(readFileSync(new URL('../../../src/modules/traffic/data/moose-jaw.json', import.meta.url), 'utf8'));

/** Count meaningful bank-sign reversals (crossing from > 5° one way to > 5° the other). */
function countBankReversals(points) {
  let flips = 0;
  let lastSign = 0;
  for (const p of points) {
    if (Math.abs(p.bankDeg) > 5) {
      const sign = Math.sign(p.bankDeg);
      if (lastSign && sign !== lastSign) flips++;
      lastSign = sign;
    }
  }
  return flips;
}

/** Signed distance along 29L from threshold (ft). */
function along29L(p) {
  const ux = DEPARTURE_END_29L.x - THRESHOLD_29L.x;
  const uy = DEPARTURE_END_29L.y - THRESHOLD_29L.y;
  const len = Math.hypot(ux, uy);
  return ((p.x - THRESHOLD_29L.x) * ux + (p.y - THRESHOLD_29L.y) * uy) / len;
}

test('PFL from High Key in 15-25 kt crosswinds flies smoothly with no wing rocking, obeys <= 45° below 2,100 ft, and crosses threshold wings level', () => {
  const winds = [
    { name: 'default 15 kt (269°T)', windFromDeg: 269, windKt: 15 },
    { name: '20 kt left crosswind (208°T)', windFromDeg: 208, windKt: 20 },
    { name: '25 kt left crosswind (208°T)', windFromDeg: 208, windKt: 25 },
    { name: '20 kt right crosswind (028°T)', windFromDeg: 28, windKt: 20 },
  ];

  for (const w of winds) {
    const geo = pflGeometry(w.windFromDeg, w.windKt);
    const fl = flyPfl(
      { x: geo.highKey.x, y: geo.highKey.y, alt: 5000, kias: 125, headingDeg: RUNWAY_29L_HDG_DEG },
      w
    );
    assert.equal(fl.outcome, 'landed', `${w.name}: expected landing, got ${fl.outcome}`);
    assert.ok(fl.touchdown.alongFt >= 0 && fl.touchdown.alongFt <= 2600, `${w.name}: touchdown ${fl.touchdown.alongFt.toFixed(0)} ft should be in the first third`);

    // A left-hand PFL circle from High Key turns left continuously; <= 2 reversals rules out polygon wing-rocking
    // while allowing a minor centerline trim on short final.
    const flips = countBankReversals(fl.points);
    assert.ok(flips <= 2, `${w.name}: expected smooth left-hand circle (<= 2 bank flips), saw ${flips}`);

    // SMM 13.14: at or below the 2,100 ft gate, never exceed 45° bank (allowing 1° discrete-step margin).
    const maxLowBank = Math.max(0, ...fl.points.filter((p) => p.alt <= 2100).map((p) => Math.abs(p.bankDeg)));
    assert.ok(maxLowBank <= 46, `${w.name}: bank below 2,100 ft reached ${maxLowBank.toFixed(1)}° (limit 45°)`);

    // Spec 4.5 item 13: wings level crossing the threshold (±5° shared bank margin, the design notes).
    const crossing = fl.points.find((p) => p.alt < 3000 && along29L(p) >= 0);
    assert.ok(crossing, `${w.name}: never crossed the threshold`);
    assert.ok(Math.abs(crossing.bankDeg) <= 5, `${w.name}: bank at threshold was ${crossing.bankDeg.toFixed(1)}° (expected <= 5°)`);

    // Monotonic flare (TR-214): once final flare begins, sink rate should not jump downward (no duck-under porpoise).
    const flarePts = fl.points.filter((p) => p.segmentType === 'flare');
    for (let i = 2; i < flarePts.length; i++) {
      const sinkPrev = -(flarePts[i - 1].alt - flarePts[i - 2].alt) / 0.25 * 60;
      const sinkCur = -(flarePts[i].alt - flarePts[i - 1].alt) / 0.25 * 60;
      assert.ok(sinkCur <= sinkPrev + 25, `${w.name}: flare pitched down (${sinkPrev.toFixed(0)} -> ${sinkCur.toFixed(0)} fpm)`);
    }

    // Gate check passes on profile.
    assert.ok(fl.gate?.ok, `${w.name}: missed 2,100 ft gate (${JSON.stringify(fl.gate)})`);
  }
});

test('Wind-shifted High Key moves upwind at >= 15 kt and stays over threshold in light/calm wind (EFIG p.406/p.410)', () => {
  const calmHk = highKeyPointForWind({ windFromDeg: 269, windKt: 10 });
  assert.ok(Math.hypot(calmHk.x - HIGH_KEY_PT.x, calmHk.y - HIGH_KEY_PT.y) < 1, 'below 15 kt High Key stays at threshold');

  const windy = { windFromDeg: 208, windKt: 20 };
  const windyHk = highKeyPointForWind(windy);
  const geo = pflGeometry(windy.windFromDeg, windy.windKt);
  assert.ok(Math.hypot(windyHk.x - geo.highKey.x, windyHk.y - geo.highKey.y) < 1, 'Practice High Key and PFL High Key agree');
  // 20 kt from 208°T shifts upwind toward 208°T (south-southwest) by ~2,000 ft (±100 ft shared distance margin).
  const shiftFt = Math.hypot(windyHk.x - THRESHOLD_29L.x, windyHk.y - THRESHOLD_29L.y);
  assert.ok(Math.abs(shiftFt - 2000) <= 100, `20 kt shift was ${shiftFt.toFixed(0)} ft (expected ~2,000 ft)`);
});

test('Live Area PFL spawn in 20 kt crosswind starts smoothly without a frame-1 S-turn whip and lands for a touch-and-go', () => {
  const setup = structuredClone(MOOSE_JAW);
  setup.windFromDeg = 208;
  setup.windKt = 20;
  setup.aircraft = [];
  const sim = createSim(setup);
  const id = sim.spawnPflFromArea({ altFt: 7500, distNm: 6, radialDeg: 180 });
  let ac = sim.state().aircraft.find((a) => a.id === id);

  let maxFirst15sBank = 0;
  let maxLowBank = 0;
  const trace = [];
  // 10 minutes safety stop for a 6 NM 7,500 ft glide.
  for (let i = 0; i < 12000 && ac && ac.active && ac.engineFailed; i++) {
    sim.stepTo(sim.t + STEP_SEC);
    ac = sim.state().aircraft.find((a) => a.id === id);
    if (!ac) break;
    trace.push({ bankDeg: ac.bankDeg });
    if (i < Math.round(15 / STEP_SEC)) maxFirst15sBank = Math.max(maxFirst15sBank, Math.abs(ac.bankDeg));
    if (ac.alt <= 2100) maxLowBank = Math.max(maxLowBank, Math.abs(ac.bankDeg));
  }

  // An Area PFL spawning already pointed toward Moose Jaw only needs a gentle crab/intercept (<= 25° rules out
  // the prior 61° frame-1 Hermite whip; <= 4 reversals rules out the prior 23-reversal polygon rocking).
  assert.ok(maxFirst15sBank <= 25, `Area spawn whipped to ${maxFirst15sBank.toFixed(1)}° in the first 15 s`);
  assert.ok(countBankReversals(trace) <= 4, `Area PFL rocked wings (${countBankReversals(trace)} reversals)`);
  assert.ok(maxLowBank <= 46, `Area PFL exceeded 45° below 2,100 ft (${maxLowBank.toFixed(1)}°)`);
  assert.equal(ac.engineFailed, false, 'Area PFL should land and return to touch-and-go');
  assert.equal(ac.status, 'flying', 'Area PFL should remain flying after touch-and-go');
});

test('Unmakeable glide ejects near Low Key height for real engine failures, while Practice High Key always goes around (TR-75, TR-215)', () => {
  // 12 NM east at 5,000 ft (3,108 ft AGL) against a 20 kt headwind cannot make 29L (~6 NM clean max glide).
  const fl = flyPfl(
    { x: THRESHOLD_29L.x + 12 * 6076.12, y: THRESHOLD_29L.y, alt: 5000, kias: 180, headingDeg: 270 },
    { windFromDeg: 298, windKt: 20 },
    { fromArea: true }
  );
  assert.equal(fl.outcome, 'eject', 'physically unreachable real engine failure must eject');
  // Ejects near Low Key height (3,700 ft MSL) — well above the ground (1,892 ft MSL).
  assert.ok(fl.eject.alt >= FIELD_ELEV_FT + 1000, `ejected too low at ${fl.eject.alt.toFixed(0)} ft MSL`);

  // Practice High Key never ejects even if wind or altitude leaves it unable to reach the runway (TR-75).
  const practiceShort = flyPfl(
    { ...THRESHOLD_29L, alt: 3200, kias: 120, headingDeg: RUNWAY_29L_HDG_DEG },
    { windFromDeg: 298, windKt: 30 },
    { practice: true }
  );
  assert.equal(practiceShort.outcome, 'go_around', `Practice High Key must go around, got ${practiceShort.outcome}`);
});
