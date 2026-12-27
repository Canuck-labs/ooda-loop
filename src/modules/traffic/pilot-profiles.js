// Single source of truth for Traffic Sim Pilot OODA & stochastic flying skill profiles (TR-253).
//
// Zero-import leaf module (out-degree 0, cycle-free like manoeuvres.js): defines the four real
// 15 Wing Moose Jaw pilot profiles (`phase2_solo`, `phase3_solo`, `new_ip`, `exp_ip`), `ideal` [OFF]
// default, `mixed_wing` (25/25/25/25 deterministic by callsign hash), shared modifiers, workload weights,
// lateral phase caps, and unstable-approach gates.
// Every parameter marked `// est.` is an uncalibrated starting estimate until the owner / the co-author / manual ruling.

/** Revision stamp appended to Monte Carlo scenarioId cache keys whenever non-ideal profile parameters change. */
export const PILOT_PARAM_VERSION = 'p1';

/**
 * Calibrated universal discrete noise multiplier for the 0.05 s / 0.5 s 2nd-order spring-damper ODE.
 * Empirically calibrated in Task 0 Trial 2 (`1.0190–1.0211` across all 4 Moose Jaw profiles over 10 sim-hours).
 */
export const PILOT_SPRING_W_SCALE = 1.02; // est. (calibrated Task 0 Trial 2)

/** Ordered list of concrete flying skill profile IDs used for Mixed Wing 25/25/25/25 assignment. */
export const PILOT_SKILL_IDS = Object.freeze(['phase2_solo', 'phase3_solo', 'new_ip', 'exp_ip']);

/** Ordered list of selectable Pilot Profile preset IDs (Ideal [OFF] first). */
export const PILOT_PROFILE_IDS = Object.freeze([
  'ideal',
  'phase2_solo',
  'phase3_solo',
  'new_ip',
  'exp_ip',
  'mixed_wing',
]);

/** Frozen table of 15 Wing Moose Jaw pilot skill profiles and presets (the design notes Sec 2). */
export const PILOT_PROFILES = Object.freeze({
  ideal: Object.freeze({
    id: 'ideal',
    label: 'Ideal [OFF]',
    badge: null,
    enabled: false,
  }),
  phase2_solo: Object.freeze({
    id: 'phase2_solo',
    label: 'Phase 2 Solo',
    badge: 'P2',
    enabled: true,
    attn: Object.freeze({ onScanSec: 55, lapseSec: 11, maxLapseSec: 32 }), // est.
    alt: Object.freeze({ sigmaFt: 50, periodSec: 75, zeta: 0.50, noticeFt: 140, capFt: 260 }), // est.
    winAlt: Object.freeze({ sigmaFt: 55 }), // est.
    lat: Object.freeze({ sigmaFt: 155, periodSec: 95, zeta: 0.55, dwWidthSigmaFt: 350 }), // est.
    speed: Object.freeze({ sigmaKt: 7.0, thrSigmaKt: 5.0, periodSec: 55, zeta: 0.60, capKt: 16 }), // est.
    geom: Object.freeze({ breakSigmaFt: 600, perchSigmaFt: 450, bankComp: 0.60 }), // est.
    ooda: Object.freeze({ acqMeanSec: 8.0, decideSec: 2.6, distAddSec: 3.5, coastSec: 9.0, startleSec: 1.9 }), // est.
    spacing: Object.freeze({ rangeLogSigma: 0.22, closureSigma: 0.18, mixedBias: 0.18, blunderChance: 0.05 }), // est.
  }),
  phase3_solo: Object.freeze({
    id: 'phase3_solo',
    label: 'Phase 3 Solo',
    badge: 'P3',
    enabled: true,
    attn: Object.freeze({ onScanSec: 105, lapseSec: 8, maxLapseSec: 24 }), // est.
    alt: Object.freeze({ sigmaFt: 28, periodSec: 60, zeta: 0.72, noticeFt: 95, capFt: 190 }), // est.
    winAlt: Object.freeze({ sigmaFt: 32 }), // est.
    lat: Object.freeze({ sigmaFt: 95, periodSec: 78, zeta: 0.72, dwWidthSigmaFt: 220 }), // est.
    speed: Object.freeze({ sigmaKt: 4.5, thrSigmaKt: 3.5, periodSec: 48, zeta: 0.75, capKt: 11 }), // est.
    geom: Object.freeze({ breakSigmaFt: 360, perchSigmaFt: 260, bankComp: 0.82 }), // est.
    ooda: Object.freeze({ acqMeanSec: 4.5, decideSec: 1.8, distAddSec: 2.8, coastSec: 13.0, startleSec: 1.4 }), // est.
    spacing: Object.freeze({ rangeLogSigma: 0.14, closureSigma: 0.11, mixedBias: 0.08, blunderChance: 0.025 }), // est.
  }),
  new_ip: Object.freeze({
    id: 'new_ip',
    label: 'New IP',
    badge: 'IP-N',
    enabled: true,
    attn: Object.freeze({ onScanSec: 125, lapseSec: 8, maxLapseSec: 22 }), // est.
    alt: Object.freeze({ sigmaFt: 25, periodSec: 55, zeta: 0.80, noticeFt: 85, capFt: 160 }), // est.
    winAlt: Object.freeze({ sigmaFt: 25 }), // est.
    lat: Object.freeze({ sigmaFt: 75, periodSec: 70, zeta: 0.80, dwWidthSigmaFt: 160 }), // est.
    speed: Object.freeze({ sigmaKt: 3.5, thrSigmaKt: 2.5, periodSec: 45, zeta: 0.82, capKt: 9 }), // est.
    geom: Object.freeze({ breakSigmaFt: 240, perchSigmaFt: 180, bankComp: 0.90 }), // est.
    ooda: Object.freeze({ acqMeanSec: 3.5, decideSec: 1.5, distAddSec: 3.0, coastSec: 16.0, startleSec: 1.3 }), // est.
    spacing: Object.freeze({ rangeLogSigma: 0.11, closureSigma: 0.08, mixedBias: 0.04, blunderChance: 0.015 }), // est.
  }),
  exp_ip: Object.freeze({
    id: 'exp_ip',
    label: 'Experienced IP',
    badge: 'IP-E',
    enabled: true,
    attn: Object.freeze({ onScanSec: 250, lapseSec: 4, maxLapseSec: 12 }), // est.
    alt: Object.freeze({ sigmaFt: 12, periodSec: 50, zeta: 0.90, noticeFt: 60, capFt: 100 }), // est.
    winAlt: Object.freeze({ sigmaFt: 14 }), // est.
    lat: Object.freeze({ sigmaFt: 40, periodSec: 60, zeta: 0.90, dwWidthSigmaFt: 90 }), // est.
    speed: Object.freeze({ sigmaKt: 2.0, thrSigmaKt: 1.5, periodSec: 40, zeta: 0.90, capKt: 5 }), // est.
    geom: Object.freeze({ breakSigmaFt: 140, perchSigmaFt: 100, bankComp: 1.00 }), // est.
    ooda: Object.freeze({ acqMeanSec: 2.0, decideSec: 1.0, distAddSec: 2.0, coastSec: 20.0, startleSec: 1.0 }), // est.
    spacing: Object.freeze({ rangeLogSigma: 0.08, closureSigma: 0.05, mixedBias: 0.00, blunderChance: 0.005 }), // est.
  }),
  mixed_wing: Object.freeze({
    id: 'mixed_wing',
    label: 'Mixed Wing',
    badge: 'MIX',
    enabled: true,
    mix: true,
  }),
});

/** Shared Pilot Brain modifiers, visual cone, physical/ruling boundaries, and radio limits (Sec 2). */
export const PILOT_SHARED = Object.freeze({
  distractedStiffMult: 0.15, // est.: reduced spring restoration while distracted below noticeFt
  distractedNoiseMult: 1.5, // est.: larger wandering excitation while distracted
  distractedAcqMult: 0.25, // est.: visual acquisition rate multiplier while distracted
  distractedBlunderMult: 3.0, // est.: spacing blunder tail multiplier while distracted
  visRangeNm: 2.0, // est. (TR-241)
  visFovHalfDeg: 150, // est. (TR-241)
  lowWingBlindConeDeg: 22, // est. (TR-222)
  visFarNm: 1.0, // est.: acquisition ×0.5 beyond 1 NM
  visFarAcqMult: 0.5, // est.
  visOffAxisDeg: 60, // est.: acquisition ×0.5 beyond 60° off nose
  visOffAxisAcqMult: 0.5, // est.
  perchEarlyMinFt: -800, // est.: earliest discrete perch offset, ft
  perchLateMaxFt: 1500, // est.: latest discrete perch offset, ft
  stallMarginKt: 5, // physical floor: >= stall + 5 kt
  winAltMaxAglFrac: 0.4, // est. (Sec 8 #6): Window glide-path err <= 0.4 * hAgl
  flareFromFt: 15, // SMM 4.9 para 15 / TR-244: glide-path error tapers to 0 before flare
  radioTxDurationSec: 3.0, // est.: single shared CYMJ VHF channel tx length
  radioCueRadiusNm: 3.0, // est.: VHF pilot/tower traffic cue range
  towerCallGlobalCooldownSec: 5.0, // est.: Tower traffic call global rate limit
  towerCallPairCooldownSec: 20.0, // est.: Tower traffic call per-ordered-pair cooldown
});

/** Exogenous phase workload multipliers on attention lapse entry rate (`FPO-F28`, all est.). */
export const PHASE_WORKLOAD_MULT = Object.freeze({
  break: 1.8, // est.
  downwind: 1.8, // est.
  final_turn: 1.4, // est.
  final: 1.0, // est.
  initial: 0.7, // est.
  climb: 0.7, // est.
  climb_out: 0.7, // est.
  crosswind: 0.7, // est.
  outer_downwind: 0.7, // est.
  rejoin: 0.7, // est.
  straight_in: 0.7, // est.
  base: 1.0, // est.
  go_around: 1.4, // est.
  closed_pattern: 1.4, // est.
  breakout: 1.4, // est.
});

/** Lateral track phase gains and hard caps safely inside `FPO-F9` arrival/pattern gates (all est.). */
export const LATERAL_PHASE_LIMITS = Object.freeze({
  initial: Object.freeze({ gain: 0.5, capFt: 150 }), // est.
  break: Object.freeze({ gain: 0.5, capFt: 150 }), // est.
  downwind: Object.freeze({ gain: 1.0, capFt: 450 }), // est.
  outer_downwind: Object.freeze({ gain: 1.0, capFt: 450 }), // est.
  crosswind: Object.freeze({ gain: 1.0, capFt: 450 }), // est.
  rejoin: Object.freeze({ gain: 0.8, capFt: 220 }), // est.: safely < JOIN_NEAR_FT (300 ft)
  climb: Object.freeze({ gain: 0.4, capFt: 75 }), // est.
  climb_out: Object.freeze({ gain: 0.4, capFt: 75 }), // est.
  touch_and_go: Object.freeze({ gain: 0.4, capFt: 75 }), // est.
  final_turn: Object.freeze({ gain: 0.5, capFt: 250 }), // est.
  final: Object.freeze({ gain: 0.15, capFt: 60 }), // est.: tapers linearly to 0 ft at threshold
  straight_in: Object.freeze({ gain: 0.5, capFt: 150 }), // est.: outside Window; inside Window tapers like final to 0 ft at threshold
});

/** Unstable-approach go-around trigger gates at Window (default 0.75 NM; live gate uses weather.js windowOf per fleet, W-01) & Short Final (0.35 NM) (all est.). */
export const UNSTABLE_GATES = Object.freeze({
  windowNm: 0.75, // SMM 4.7 para 12 (fallback default; sim.js uses weather.js windowOf(pattern) per fleet, TR-284 W-01)
  windowAltErrFt: 120, // est.
  windowSpeedOverKt: 15, // est.
  windowCrossErrFt: 350, // est.
  shortFinalNm: 0.35, // est. (~100 ft AGL)
  shortFinalAltHighFt: 60, // est.
  shortFinalSpeedOverKt: 12, // est.
  shortFinalCrossErrFt: 180, // est.
});

/** Returns true when `profileId` selects an active non-Ideal Pilot Brain preset. */
export function isPilotProfileActive(profileId) {
  return Boolean(typeof profileId === 'string' && profileId !== 'ideal' && Object.hasOwn(PILOT_PROFILES, profileId) && PILOT_PROFILES[profileId]?.enabled);
}

/**
 * Resolves a profile preset ID and deterministic 32-bit callsign hash to a concrete skill profile object,
 * or `null` when `'ideal'` / unknown. For `'mixed_wing'`, deterministically assigns 25/25/25/25 across
 * `PILOT_SKILL_IDS` by `(callsignHash >>> 0) % 4`.
 */
export function resolvePilotProfile(profileId, callsignHash) {
  if (!isPilotProfileActive(profileId)) return null;
  const def = PILOT_PROFILES[profileId];
  if (def.mix) {
    const skillId = PILOT_SKILL_IDS[(callsignHash >>> 0) % PILOT_SKILL_IDS.length];
    return PILOT_PROFILES[skillId] ?? null;
  }
  return def;
}
