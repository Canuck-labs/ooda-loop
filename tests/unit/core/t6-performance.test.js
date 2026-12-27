// Checks: the T-6A performance model against published figures, and that its limits, turns, glide and split S behave.
// Serves: ALL-R20, ALL-R22, ALL-R28.
// Expected values: EASA certificates, US Air Force and Navy fact sheets (listed in src/core/t6a-airframe.js), standard
//   atmosphere and standard aerodynamics. None comes from a performance chart.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  T6A_LIMITS, T6A_PERFORMANCE, stallLimitG, availableG, iasToTasKt, tasToIasKt, energyHeightFt,
  thrustPerWeight, dragPerWeight, excessThrustPerWeight,
  T6A_GLIDE, glideSinkFpm, glideRatio, t6aExcessFn,
  T6A_MANOEUVRE, shakerG, splitST6A, speedOfSoundKt, machToKiasKt, maxKiasT6A, modelMaxIasT6A,
  pitchDegFromClimb,
} from '../../../src/core/t6-performance.js';
import { T6A_AIRFRAME, T6A_FIT, solveAirframe } from '../../../src/core/t6a-airframe.js';
import { makePerformance } from '../../../src/core/aircraft-performance.js';
import { isaDensityRatio, turnRadiusFt, turnRateRadPerSec } from '../../../src/core/flight-math.js';
import { KT_TO_FTPS } from '../../../src/core/units.js';

const near = (actual, expected, tol, what) => assert.ok(Math.abs(actual - expected) <= tol, `${what}: ${actual} is not ${expected} ± ${tol}`);

// ── Task 14: limits and speeds ──

test('the G and speed limits: +7/−3.5 G, +4.7 G rolling, VO 227, VMO 316 KIAS, 6,100 lb', () => {
  assert.deepEqual(
    { maxG: T6A_LIMITS.maxG, minG: T6A_LIMITS.minG, rollingMaxG: T6A_LIMITS.rollingMaxG, rollingMinG: T6A_LIMITS.rollingMinG },
    { maxG: 7, minG: -3.5, rollingMaxG: 4.7, rollingMinG: 0 });
  assert.equal(T6A_LIMITS.voKias, 227);
  assert.equal(T6A_LIMITS.vmoKias, 316);
  assert.equal(T6A_LIMITS.weightLb, 6100); // The owner's ruling
  assert.equal(T6A_LIMITS.stallKias, 84, 'the PC-9M stall, 77 KCAS at 5,180 lb, at this weight');
  assert.throws(() => { T6A_LIMITS.maxG = 8; }, TypeError);
});

test('the stall line: (KIAS ÷ 84)², reaching 7 G at 222.2 KIAS', () => {
  near(stallLimitG(84), 1, 1e-12, '1 G at the stall speed');
  near(stallLimitG(100), 1.417, 0.001, '100 KIAS');
  near(stallLimitG(150), 3.189, 0.001, '150 KIAS');
  near(stallLimitG(200), 5.669, 0.001, '200 KIAS');
  near(stallLimitG(84 * Math.sqrt(7)), 7, 1e-12, 'corner');
  near(84 * Math.sqrt(7), 222.2, 0.05, 'corner speed');
});

test('available G: the stall line, capped at +7 G, or +4.7 G while rolling', () => {
  near(availableG(150), 3.189, 0.001, 'below the corner, the stall line');
  assert.equal(availableG(250), 7, 'above the corner, the limit');
  assert.equal(availableG(250, true), 4.7, 'rolling');
  near(availableG(150, true), 3.189, 0.001, 'rolling below 4.7 G: still the stall line');
  near(availableG(200, false, 83), (200 / 83) ** 2, 1e-12, 'a stall speed can be passed in');
});

test('IAS and TAS through the standard atmosphere: TAS = IAS ÷ √σ', () => {
  assert.equal(iasToTasKt(200, 0), 200, 'the same at sea level');
  near(iasToTasKt(200, 10000), 200 / Math.sqrt(isaDensityRatio(10000)), 1e-12, '10,000 ft');
  near(iasToTasKt(200, 10000), 232.7, 0.1, 'about 16 % faster at 10,000 ft');
  for (const alt of [0, 3500, 10000, 20000, 31000]) near(tasToIasKt(iasToTasKt(173, alt), alt), 173, 1e-12, `round trip at ${alt} ft`);
});

test('the Mach limit: Mmo 0.67, and the other limits unchanged', () => {
  assert.equal(T6A_LIMITS.mmo, 0.67);
  assert.deepEqual(
    { maxG: T6A_LIMITS.maxG, minG: T6A_LIMITS.minG, stallKias: T6A_LIMITS.stallKias, voKias: T6A_LIMITS.voKias, vmoKias: T6A_LIMITS.vmoKias },
    { maxG: 7, minG: -3.5, stallKias: 84, voKias: 227, vmoKias: 316 },
  );
});

test('the speed of sound in the standard atmosphere: 661.5 kt at sea level, 573.6 kt from 36,089 ft', () => {
  near(speedOfSoundKt(0), 661.48, 0.01, 'sea level');
  near(speedOfSoundKt(10000), 638.3, 0.1, '10,000 ft');
  near(speedOfSoundKt(25000), 601.9, 0.1, '25,000 ft');
  near(speedOfSoundKt(40000), 573.6, 0.1, 'the stratosphere');
  for (const bad of [NaN, Infinity]) assert.throws(() => speedOfSoundKt(bad), RangeError);
});

test('the KIAS a Mach number reads: calibrated airspeed, standard day, with compressibility', () => {
  for (const mach of [0.2, 0.5, 0.67]) near(machToKiasKt(mach, 0), mach * speedOfSoundKt(0), 1e-9, `M${mach} at sea level is its true airspeed`);
  near(machToKiasKt(0.67, 25000), 279.1, 0.1, 'M0.67 at 25,000 ft');
  near(machToKiasKt(0.67, 31000), 245.3, 0.1, 'M0.67 at 31,000 ft');
  near(machToKiasKt(0.67, 40000), 199.3, 0.1, 'M0.67 at 40,000 ft (the stratosphere)');
  near(machToKiasKt(0.67, 11000 / 0.3048 - 1e-6), machToKiasKt(0.67, 11000 / 0.3048 + 1e-6), 1e-6, 'no step at the tropopause');
  assert.ok(machToKiasKt(0.67, 25000) > tasToIasKt(0.67 * speedOfSoundKt(25000), 25000), 'above the no-compressibility IAS');
  for (const bad of [NaN, Infinity]) assert.throws(() => machToKiasKt(0.67, bad), RangeError);
  for (const bad of [-0.1, 1, NaN]) assert.throws(() => machToKiasKt(bad, 10000), RangeError);
});

// VMO 316 KIAS and Mmo 0.67 are the type certificate's (EASA.IM.A.636). The standard pitot formula on a standard day puts
// the change-over at about 18,880 ft and Mach 0.67 at 245 KIAS at 31,000 ft.
test('the top speed is VMO 316 KIAS to about 18,900 ft, then Mach 0.67', () => {
  for (const alt of [0, 5000, 10000, 15000, 18000, 18800]) assert.equal(maxKiasT6A(alt), 316, `${alt} ft: VMO`);
  near(maxKiasT6A(20000), 309.1, 0.1, '20,000 ft');
  near(maxKiasT6A(25000), 279.1, 0.1, '25,000 ft');
  near(maxKiasT6A(31000), 245.3, 0.1, '31,000 ft');
  assert.ok(maxKiasT6A(19000) < 316, 'Mach is the limit by 19,000 ft');
  for (const alt of [20000, 25000, 31000]) assert.equal(maxKiasT6A(alt), machToKiasKt(T6A_LIMITS.mmo, alt), `${alt} ft is Mach 0.67`);
  for (const bad of [NaN, -Infinity]) assert.throws(() => maxKiasT6A(bad), RangeError);
});

test('the top speed on the model\'s own IAS: flown there, the model is never over Mach 0.67', () => {
  for (const alt of [0, 5000, 10000, 15000, 17000]) assert.equal(modelMaxIasT6A(alt), 316, `${alt} ft: VMO`);
  near(modelMaxIasT6A(20000), 300.4, 0.1, '20,000 ft');
  near(modelMaxIasT6A(25000), 270.0, 0.1, '25,000 ft');
  near(modelMaxIasT6A(31000), 236.1, 0.1, '31,000 ft');
  for (let alt = 0; alt <= 31000; alt += 500) {
    const mach = iasToTasKt(modelMaxIasT6A(alt), alt) / speedOfSoundKt(alt);
    assert.ok(mach <= T6A_LIMITS.mmo + 1e-12, `${alt} ft: Mach ${mach}`);
    assert.ok(modelMaxIasT6A(alt) <= maxKiasT6A(alt), `${alt} ft: never above the reference line`);
  }
  // Flying the reference KIAS line on the model's IAS would be over Mach 0.67.
  near(iasToTasKt(maxKiasT6A(25000), 25000) / speedOfSoundKt(25000), 0.693, 0.001, 'the reference line flown on the model basis at 25,000 ft');
  for (const bad of [NaN, Infinity]) assert.throws(() => modelMaxIasT6A(bad), RangeError);
});

test('energy height: altitude + V²/2g', () => {
  assert.equal(energyHeightFt(5000, 0), 5000);
  near(energyHeightFt(0, 200), (200 * 1.68781) ** 2 / (2 * 32.174), 1e-9, '200 KTAS at sea level');
  near(energyHeightFt(0, 200), 1771, 1, 'about 1,770 ft');
  near(energyHeightFt(3500, 220) - energyHeightFt(3500, 145), 1212, 1, '220 to 145 KTAS is worth about 1,212 ft');
});

// ── Thrust and drag ──

test('the published top speed, climb and time to height: 270 kt at 1,000 ft, 3,100 ft/min, 18,000 ft in about 6 minutes, at the 6,500 lb they belong to', () => {
  const { excessThrustPerWeight } = makePerformance({ ...T6A_PERFORMANCE, fit: solveAirframe(T6A_AIRFRAME) });
  const climbFpm = (kias, altFt) => excessThrustPerWeight(kias, altFt, 1) * iasToTasKt(kias, altFt) * KT_TO_FTPS * 60;
  assert.ok(excessThrustPerWeight(tasToIasKt(260, 1000), 1000, 1) > 0 && excessThrustPerWeight(tasToIasKt(280, 1000), 1000, 1) < 0, 'level top speed at 1,000 ft is 270 kt ± 10');
  near(climbFpm(140, 0), 3100, 100, 'initial climb');
  let minutes = 0;
  for (let alt = 50; alt < 18000; alt += 100) minutes += 100 / climbFpm(140, alt);
  near(minutes, 6, 0.5, 'minutes to 18,000 ft'); // the fact sheet says under six; half a minute is under 10 %
});

test('drag: a zero-lift part plus a part growing with G²', () => {
  near(dragPerWeight(200, 0, 3) - dragPerWeight(200, 0, 1), 8 * T6A_FIT.dragB / 200 ** 2, 1e-12, 'G² part');
  assert.equal(dragPerWeight(180, 20000, 2), dragPerWeight(180, 0, 2), 'at a given IAS, drag does not change with height');
});

test('excess thrust: thrust minus drag', () => {
  for (const [kias, alt, g] of [[140, 0, 2.8], [200, 10000, 1], [250, 20000, 4]]) {
    near(excessThrustPerWeight(kias, alt, g), thrustPerWeight(kias, alt) - dragPerWeight(kias, alt, g), 1e-15, `${kias} KIAS, ${alt} ft, ${g} G`);
  }
});

test('t6aExcessFn: excess thrust for stepPointMass, which passes true airspeed', () => {
  near(t6aExcessFn(iasToTasKt(180, 12000), 12000, 3), excessThrustPerWeight(180, 12000, 3), 1e-12, '180 KIAS at 12,000 ft, 3 G');
});

const DEG = 180 / Math.PI;

test('the model\'s corner: 7 G first at 222.2 KIAS (84 kt × √7); 34.1°/s on a 631 ft radius there, sea level', () => {
  near(T6A_LIMITS.stallKias * Math.sqrt(T6A_LIMITS.maxG), 222.2, 0.05, 'corner speed');
  const v = iasToTasKt(222.2, 0) * KT_TO_FTPS;
  near(turnRateRadPerSec(v, 7) * DEG, 34.1, 0.1, 'instantaneous rate at 7 G');
  near(turnRadiusFt(v, 7), 631, 1, 'radius at 7 G');
});

// ── Glide ──

test('glide: gear and flap shorten it, and the sink rate grows with height', () => {
  assert.ok(glideRatio('clean') > glideRatio('gearDown') && glideRatio('gearDown') > glideRatio('flapsTakeoff') && glideRatio('flapsTakeoff') > glideRatio('landing'));
  near(1 / dragPerWeight(T6A_GLIDE.clean.kias, 0, 1), glideRatio('clean'), 0.05, 'the clean glide is the clean drag');
  near(glideSinkFpm('clean', 125, 0), 125 * KT_TO_FTPS * 60 / glideRatio('clean'), 1e-9, 'clean at sea level');
  assert.ok(glideSinkFpm('clean', 125, 10000) > glideSinkFpm('clean', 125, 0), 'faster sink higher up');
  assert.throws(() => glideSinkFpm('Clean', 125, 0), { name: 'RangeError', message: /clean, gearDown, flapsTakeoff, landing, windmilling/ });
  assert.throws(() => glideRatio('spoilers'), RangeError);
});

// ── The stick shaker and the split S (the owner, 2026-09-30 09:27Z) ──
// Manoeuvre pulls fly in the shaker, not on the stall line: the shaker comes
// on at least 5 kt above the stall (14 CFR 23.207), taken as 7 kt, so the G is
// (KIAS ÷ 93)². Split S pulls go up to 5 G (the owner; AIF 2410's maximum).

test('the manoeuvre numbers: shaker 7 kt above the stall, split S 5 G, 90°/s roll, 20° nose up, 0.5 G roll', () => {
  assert.deepEqual({ ...T6A_MANOEUVRE }, { shakerMarginKt: 7, splitSMaxG: 5, rollRateDegPerSec: 90, splitSNoseUpDeg: 20, splitSRollG: 0.5 });
  assert.ok(Object.isFrozen(T6A_MANOEUVRE));
});

test('shakerG: 1 G at 91 KIAS, (KIAS ÷ 91)² above it, capped at the envelope\'s 7 G unless told', () => {
  near(shakerG(91), 1, 1e-12, 'shaker at 91 KIAS');
  near(shakerG(110), (110 / 91) ** 2, 1e-12, 'shaker at 110 KIAS');
  near(shakerG(182), 4, 1e-12, 'shaker at 182 KIAS');
  near(shakerG(240), (240 / 91) ** 2, 1e-12, 'shaker at 240 KIAS');
  assert.equal(shakerG(250), 7);
  assert.equal(shakerG(316), 7);
  assert.equal(shakerG(250, { maxG: T6A_MANOEUVRE.splitSMaxG }), 5);
  // Settings: another stall speed, margin or cap.
  near(shakerG(110, { stallKias: 83 }), (110 / 90) ** 2, 1e-12, 'shaker, 83 kt stall');
  near(shakerG(110, { marginKt: 0 }), stallLimitG(110), 1e-12, 'no margin is the stall line');
  assert.equal(shakerG(250, { maxG: 4 }), 4);
});

test('shakerG is always below the stall line and never above availableG', () => {
  for (let kias = 60; kias <= 316; kias += 1) {
    assert.ok(shakerG(kias) < stallLimitG(kias), `${kias} KIAS`);
    assert.ok(shakerG(kias) <= availableG(kias), `${kias} KIAS`);
  }
});

test('the split S from 110 KIAS at 10,000 ft: about 2,000 ft below the top (SMM 14.16 para 40), faster at the exit, inside 7 G', (t) => {
  const r = splitST6A(110, 10000);
  near(r.fromTopFt, 2000, 200, 'loss from the top: the SMM says approximately, so within 10 %');
  assert.ok(r.exitKias > 110, `exit ${r.exitKias} KIAS`);
  // The owner's G rule (11 Oct 2026): over 7 G fails, over 5 G is a caution only.
  assert.ok(r.peakG <= 7, `peak ${r.peakG} G`);
  if (r.peakG > 5) t.diagnostic(`caution: peak ${r.peakG.toFixed(2)} G, over 5 G`);
  // A generous limit: a split S is well under a minute; 60 s would mean it is stuck (the model's own guard stops at 120 s).
  assert.ok(r.timeSec > 0 && r.timeSec < 60, `time ${r.timeSec} s`);
  assert.equal(r.completed, true);
});

test('the split S against the SMM (14.16 para 40, about 2,000 ft) over its 100 to 120 KIAS entries', (t) => {
  for (const kias of [100, 110, 120]) {
    const r = splitST6A(kias, 10000);
    // The SMM says approximately 2,000 ft, so within 10 %.
    assert.ok(Math.abs(r.fromTopFt - 2000) < 200, `${kias} KIAS: ${r.fromTopFt} ft from the top`);
    assert.ok(r.peakG <= 7, `${kias} KIAS: peak ${r.peakG} G`); // The owner's G rule: over 7 G fails
    if (r.peakG > 5) t.diagnostic(`caution: ${kias} KIAS peak ${r.peakG.toFixed(2)} G, over 5 G`);
  }
});

test('the split S in the shaker loses more height than the old pull on the stall line', () => {
  const stallLine = splitST6A(110, 10000, { marginKt: 0, maxG: 7 });
  assert.ok(splitST6A(110, 10000).lossFt > stallLine.lossFt + 200);
  // A lower G cap loses more still.
  assert.ok(splitST6A(110, 10000, { maxG: 4 }).lossFt > splitST6A(110, 10000).lossFt + 100);
});

test('the split S loses height, more the faster it starts, and ends level and upright', () => {
  assert.ok(splitST6A(110, 10000).lossFt > 0, 'a split S always ends lower than it started');
  let last = 0;
  for (const kias of [100, 120, 140, 160, 220]) {
    const r = splitST6A(kias, 10000);
    assert.ok(r.lossFt > last, `${kias} KIAS: ${r.lossFt} ft`);
    last = r.lossFt;
  }
  const r = splitST6A(110, 10000);
  near(r.exitClimbDeg, 0, 0.5, 'exit climb angle');
  assert.ok(r.exitUpright, 'upright at the exit');
});

test('below the shaker speed the nose cannot come up, so the split S starts with the roll', () => {
  const slow = splitST6A(90, 10000);
  near(slow.fromTopFt, slow.lossFt, 1e-9, 'no height gained first');
  // About 300 ft more from the entry than a 100 KIAS entry, which climbs first; the same from the top.
  const r100 = splitST6A(100, 10000);
  assert.ok(slow.lossFt > r100.lossFt + 250, `${slow.lossFt} vs ${r100.lossFt}`);
  near(slow.fromTopFt, r100.fromTopFt, 20, 'loss from the top');
});

test('the split S settings: roll left, roll rate, nose up, roll G, stall speed', () => {
  const base = splitST6A(110, 10000);
  const left = splitST6A(110, 10000, { rollLeft: true });
  near(left.lossFt, base.lossFt, 1e-6, 'a left roll loses the same');
  near(left.turnDeg, -base.turnDeg, 1e-6, 'a left roll mirrors the heading');
  assert.ok(splitST6A(110, 10000, { noseUpDeg: 0 }).lossFt > base.lossFt + 100, 'without raising the nose first it loses more');
  assert.ok(splitST6A(110, 10000, { stallKias: 81 }).lossFt < base.lossFt - 50, 'an 81 kt stall pulls harder');
});

test('the split S flies from a slow or a fast entry, says when it cannot finish, and refuses what it cannot fly', () => {
  for (const kias of [1, 60, 93, 316]) {
    const r = splitST6A(kias, 10000);
    assert.ok(Number.isFinite(r.lossFt) && r.timeSec < 120 && r.completed, `${kias} KIAS`);
  }
  const stuck = splitST6A(110, 10000, { maxG: 1 });
  assert.equal(stuck.completed, false, 'a 1 G pull never comes level');
  // The 120 s guard is a safety stop in the model (Q-T13, decided): a pull that can never come level stops there.
  near(stuck.timeSec, 120, 0.05, 'stopped at the 120 s safety guard');
  for (const [kias, alt] of [[0.5, 10000], [0, 10000], [-1, 10000], [317, 10000], [NaN, 10000], [110, NaN], [110, Infinity]]) {
    assert.throws(() => splitST6A(kias, alt), RangeError, `${kias} KIAS at ${alt} ft`);
  }
});

test('nose attitude: climb angle plus angle of attack, more nose up when slower, pulling or climbing', () => {
  // Properties only: the angle-of-attack size is an estimate (T6A_PITCH), so no exact attitude is pinned here.
  const tas = (kias) => iasToTasKt(kias, 3500) * KT_TO_FTPS;
  const level220 = pitchDegFromClimb(0, tas(220), 220, 1);
  const level140 = pitchDegFromClimb(0, tas(140), 140, 1);
  assert.ok(level220 > 0 && level220 < level140, 'level flight is a little nose up, more so when slower');
  assert.ok(pitchDegFromClimb(0, tas(220), 220, 2) > level220, 'a 2 G turn needs more angle of attack');
  const climbFtps = 2000 / 60;
  const climb = pitchDegFromClimb(climbFtps, tas(180), 180, 1) - pitchDegFromClimb(0, tas(180), 180, 1);
  assert.ok(Math.abs(climb - Math.asin(climbFtps / tas(180)) * 180 / Math.PI) < 1e-9, 'a climb adds its flight path angle');
});
