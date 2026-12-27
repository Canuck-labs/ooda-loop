// Pure Pilot Brain state, keyed deterministic counter PRNG, exogenous 2-state attention chain,
// and 2nd-order noise-driven spring-damper altitude, lateral, and speed channels (TR-253 / TR-254).
//
// Imports ONLY `./pilot-profiles.js` (zero sim/DOM/core dependencies). Zero stored closures, zero
// `Math.log`/`Math.cos`/`Math.exp` in the runtime loop (`FPO-F20`, `FPO-F25`), and flat primitive-only
// state so `GROUPS` shallow-copies rewind cleanly and identically.

import {
  PILOT_PROFILES,
  PILOT_SKILL_IDS,
  PILOT_SHARED,
  PILOT_SPRING_W_SCALE,
  PHASE_WORKLOAD_MULT,
  resolvePilotProfile,
} from './pilot-profiles.js';

/** Orthogonal keyed PRNG stream identifiers (FPO-F20 / FPO-F25). */
export const STREAM_ID = Object.freeze({
  ATTN: 1,
  ALT: 2,
  LAT: 3,
  SPEED: 4,
  WIN_ALT: 5,
  BREAK: 6,
  PERCH: 7,
  DW_WIDTH: 8,
  ACQ: 9,
  SPACING_RANGE: 10,
  SPACING_CLOSURE: 11,
  SPACING_BLUNDER: 12,
});

const SQRT3 = Math.sqrt(3);
const INV_2_32 = 1 / 4294967296;
const HALF_TICK_DT = 0.5;
const LAT_SLEW_FTPS = 25; // est.: smooth lateral bias slew so phase-cap transitions never step
const MAX_LAT_ERR_FT = 450; // est.: max pattern lateral spring excursion around target mean
const SPEED_SLEW_KTPS = 3; // est.: smooth airspeed bias slew (kt/s)
const WIN_ALT_PERIOD_SEC = 45; // est.: Window glide-path altitude spring-damper period (s)
const WIN_ALT_SLEW_FTPS = 15; // est.: smooth Window glide-path bias slew (ft/s)

/** Precomputed spring-damper constants per skill profile (`0` sqrt/PI calls during simulation). */
const SKILL_CONSTS = Object.freeze(Object.fromEntries(
  PILOT_SKILL_IDS.map((skillId) => {
    const p = PILOT_PROFILES[skillId];
    const altOmega = (2 * Math.PI) / p.alt.periodSec;
    const altK = altOmega * altOmega;
    const altC = 2 * p.alt.zeta * altOmega;
    const altWSigma05 = p.alt.sigmaFt * PILOT_SPRING_W_SCALE * Math.sqrt((4 * p.alt.zeta * altOmega * altOmega * altOmega) / HALF_TICK_DT);
    const winOmega = (2 * Math.PI) / WIN_ALT_PERIOD_SEC;
    const winK = winOmega * winOmega;
    const winC = 2 * p.alt.zeta * winOmega;
    const winWSigma05 = p.winAlt.sigmaFt * PILOT_SPRING_W_SCALE * Math.sqrt((4 * p.alt.zeta * winOmega * winOmega * winOmega) / HALF_TICK_DT);
    const latOmega = (2 * Math.PI) / p.lat.periodSec;
    const latK = latOmega * latOmega;
    const latC = 2 * p.lat.zeta * latOmega;
    const latWSigma05 = p.lat.sigmaFt * PILOT_SPRING_W_SCALE * Math.sqrt((4 * p.lat.zeta * latOmega * latOmega * latOmega) / HALF_TICK_DT);
    const spdOmega = (2 * Math.PI) / p.speed.periodSec;
    const spdK = spdOmega * spdOmega;
    const spdC = 2 * p.speed.zeta * spdOmega;
    const spdWSigma05 = p.speed.sigmaKt * PILOT_SPRING_W_SCALE * Math.sqrt((4 * p.speed.zeta * spdOmega * spdOmega * spdOmega) / HALF_TICK_DT);
    return [skillId, Object.freeze({
      onScanSec: p.attn.onScanSec,
      lapseSec: p.attn.lapseSec,
      maxLapseSec: p.attn.maxLapseSec,
      altK,
      altKDistracted: altK * PILOT_SHARED.distractedStiffMult,
      altC,
      altWSigma05,
      altNoticeFt: p.alt.noticeFt,
      altCapFt: p.alt.capFt,
      winAltK: winK,
      winAltKDistracted: winK * PILOT_SHARED.distractedStiffMult,
      winAltC: winC,
      winAltWSigma05: winWSigma05,
      winAltNoticeFt: Math.round(p.winAlt.sigmaFt * 2.2), // est.
      latK,
      latKDistracted: latK * PILOT_SHARED.distractedStiffMult,
      latC,
      latWSigma05,
      latNoticeFt: 2.5 * p.lat.sigmaFt, // est.
      spdK,
      spdKDistracted: spdK * PILOT_SHARED.distractedStiffMult,
      spdC,
      spdWSigma05,
      spdNoticeKt: 0.65 * p.speed.capKt, // est.
      spdCapKt: p.speed.capKt,
    })];
  }),
));

/** FNV-1a 32-bit unsigned integer hash of a string callsign. */
export function hashCallsign(id) {
  const str = String(id ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Murmur3 `fmix32` finalizer for integer counter PRNG mixing. */
function fmix32(x) {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Pure keyed 32-bit integer counter PRNG returning a uniform float in `[0, 1)`.
 * Zero string allocations, zero mutable RNG state, rewind-exact for any `(seed, callHash, streamId, counter)`.
 */
export function keyedUniform(seed, callHash, streamId, counter) {
  let h = fmix32((seed | 0) ^ (callHash >>> 0));
  h = fmix32(h ^ Math.imul((streamId | 0) + 1, 0x9e3779b1));
  h = fmix32(h ^ Math.imul((counter | 0) + 1, 0x85ebca77));
  return h * INV_2_32;
}

/**
 * Approximate standard normal (`mean = 0`, `var = 1`, bounded `±3.464`) via sum-of-4-uniforms.
 * Uses pure add/mul only — zero `Math.log`/`Math.cos` cross-engine drift (`FPO-F25`).
 */
export function keyedNormal(seed, callHash, streamId, counter) {
  const base = Math.imul(counter | 0, 4);
  const u1 = keyedUniform(seed, callHash, streamId, base);
  const u2 = keyedUniform(seed, callHash, streamId, base + 1);
  const u3 = keyedUniform(seed, callHash, streamId, base + 2);
  const u4 = keyedUniform(seed, callHash, streamId, base + 3);
  return (u1 + u2 + u3 + u4 - 2) * SQRT3;
}

/**
 * Resolves the active concrete skill ID for a profile preset, callsign hash, and optional per-callsign override.
 * Returns `null` when Ideal [OFF] or explicitly overridden to `'ideal'`.
 */
export function resolveSkillId(profileId, callHash, overrideSkillId = null) {
  if (overrideSkillId != null) {
    if (overrideSkillId === 'ideal') return null;
    if (typeof overrideSkillId !== 'string' || !Object.hasOwn(PILOT_PROFILES, overrideSkillId)) return null;
    const ov = PILOT_PROFILES[overrideSkillId];
    return ov && ov.enabled && !ov.mix ? ov.id : null;
  }
  return resolvePilotProfile(profileId, callHash)?.id ?? null;
}

/**
 * Initializes one flat primitive-only Pilot Brain state object for `callsign`, or returns `null` when
 * the resolved profile is `'ideal'` / disabled. Safe for shallow `{ ...rec.pilot }` snapshot copying (`FPO-F20`).
 */
export function initPilotState(profileId, callsign, overrideSkillId = null) {
  const callHash = hashCallsign(callsign);
  const skillId = resolveSkillId(profileId, callHash, overrideSkillId);
  if (!skillId) return null;
  return {
    skillId,
    callHash,
    deviationsOn: 0,
    distracted: 0,
    lapseLeftSec: 0,
    altErrFt: 0,
    altRateFtps: 0,
    altW: 0,
    appliedAltRateFtps: 0,
    winAltErrFt: 0,
    winAltRateFtps: 0,
    winAltW: 0,
    winAltCurrentFt: 0,
    unstableCheckedWin: 0,
    unstableCheckedShort: 0,
    latErrFt: 0,
    latRateFtps: 0,
    latW: 0,
    latBiasCurrentFt: 0,
    latOffX: 0,
    latOffY: 0,
    speedErrKt: 0,
    speedRateKtps: 0,
    speedW: 0,
    speedBiasCurrentKt: 0,
    appliedSpeedBiasKt: 0,
    spacingDrawn: 0,
    spacingRangeErr: 0,
    spacingClosureErr: 0,
    spacingBlunder: 0,
    lapDrawn: 0,
    breakErrFt: 0,
    perchErrFt: 0,
    dwWidthErrFt: 0,
    pilotBreakDone: 0,
    pilotPerchDone: 0,
    lapNum: 0,
    passNum: 0,
  };
}

/**
 * Runs one `0.5 s` Pilot Brain cognitive/excitation tick.
 * CRITICAL (`FPO-F28`): The 2-state attention chain runs identically whenever `flyingDeviations || oodaPerception`,
 * driven strictly by `STREAM_ID.ATTN` and exogenous `PHASE_WORKLOAD_MULT[phase]` — never by deviation size or sightings.
 */
export function tickPilotBrain(pilot, dtTick, phase, tickIndex, seed, flags) {
  if (!pilot) return;
  const c = SKILL_CONSTS[pilot.skillId];
  if (!c) return;
  const mult = Object.hasOwn(PHASE_WORKLOAD_MULT, phase) ? PHASE_WORKLOAD_MULT[phase] : 1.0;
  const uAttn = keyedUniform(seed, pilot.callHash, STREAM_ID.ATTN, tickIndex);
  if (pilot.distracted) {
    pilot.lapseLeftSec -= dtTick;
    // Algebraic Padé [1/1] approximation to 1 - exp(-dt/tau): pure add/mul/div, zero cross-engine exp drift.
    const pExit = dtTick / (c.lapseSec + 0.5 * dtTick);
    if (pilot.lapseLeftSec <= 0 || uAttn < pExit) {
      pilot.distracted = 0;
      pilot.lapseLeftSec = 0;
    }
  } else {
    const rateDt = dtTick * mult;
    const pEnter = Math.min(0.95, rateDt / (c.onScanSec + 0.5 * rateDt));
    if (uAttn < pEnter) {
      pilot.distracted = 1;
      pilot.lapseLeftSec = c.maxLapseSec;
    }
  }

  const devOn = Boolean(flags?.flyingDeviations);
  pilot.deviationsOn = devOn ? 1 : 0;
  if (devOn) {
    const noiseMult = pilot.distracted ? PILOT_SHARED.distractedNoiseMult : 1;
    pilot.altW = c.altWSigma05 * noiseMult * keyedNormal(seed, pilot.callHash, STREAM_ID.ALT, tickIndex);
    pilot.winAltW = c.winAltWSigma05 * noiseMult * keyedNormal(seed, pilot.callHash, STREAM_ID.WIN_ALT, tickIndex);
    pilot.latW = c.latWSigma05 * noiseMult * keyedNormal(seed, pilot.callHash, STREAM_ID.LAT, tickIndex);
    pilot.speedW = c.spdWSigma05 * noiseMult * keyedNormal(seed, pilot.callHash, STREAM_ID.SPEED, tickIndex);
  } else {
    pilot.altW = 0;
    pilot.winAltW = 0;
    pilot.latW = 0;
    pilot.speedW = 0;
  }
}

/**
 * Integrates one `dt` (typically `0.05 s`) step of the 2nd-order noise-driven spring-damper altitude channel.
 * When `!eligible`, clears `altErrFt` & `altRateFtps` cleanly to `0` so `path-follower.js` slews `altBiasCurrentFt`
 * back to `0` smoothly at up to `15 ft/s` with zero altitude step.
 */
export function stepPilotAltitude(pilot, dt, eligible) {
  if (!pilot) return 0;
  if (!eligible) {
    pilot.altErrFt = 0;
    pilot.altRateFtps = 0;
    return 0;
  }
  if (!(dt > 0)) return pilot.altErrFt;
  const c = SKILL_CONSTS[pilot.skillId];
  if (!c) return 0;
  let x = pilot.altErrFt;
  let v = pilot.altRateFtps;
  const noticed = Math.abs(x) >= c.altNoticeFt;
  const k = (pilot.distracted && !noticed) ? c.altKDistracted : c.altK;
  const kd = c.altC;
  x += v * dt;
  v += (-k * x - kd * v + pilot.altW) * dt;
  const cap = c.altCapFt;
  if (x > cap) { x = cap; if (v > 0) v = 0; }
  else if (x < -cap) { x = -cap; if (v < 0) v = 0; }
  pilot.altErrFt = x;
  pilot.altRateFtps = v;
  return x;
}

/**
 * Integrates one `dt` step of the bounded Window glide-path altitude deviation channel (`STREAM_ID.WIN_ALT`),
 * enforcing a hard physical ground-clearance envelope (`>= -0.4 * hAgl` tapered linearly across `40 -> 15 ft AGL`
 * to `0.0 ft` before `flareFromFt = 15 ft`, Sec 8 #6 / `TR-244`) while preserving high-side approaches up to
 * `min(altCapFt, hAgl - flareFromFt)` so Window/Short-Final unstable high gates can fire cleanly and taper to `0`
 * before flare entry. Slews `pilot.winAltCurrentFt` at `<= 15 ft/s` and clamps post-slew inside the envelope.
 */
export function stepPilotWindowAlt(pilot, dt, eligible, hAglFt, flareFromFt = PILOT_SHARED.flareFromFt) {
  if (!pilot) return 0;
  if (!eligible || !Number.isFinite(hAglFt) || hAglFt <= flareFromFt) {
    pilot.winAltErrFt = 0;
    pilot.winAltRateFtps = 0;
    pilot.winAltCurrentFt = 0;
    return 0;
  }
  const c = SKILL_CONSTS[pilot.skillId];
  if (!c) return 0;
  const flareTaper = Math.min(1, (hAglFt - flareFromFt) / 25);
  const maxLowFt = Math.min(c.altCapFt, PILOT_SHARED.winAltMaxAglFrac * hAglFt) * flareTaper;
  const maxHighFt = Math.min(c.altCapFt, Math.max(0, hAglFt - flareFromFt));
  let x = pilot.winAltErrFt;
  let v = pilot.winAltRateFtps;
  if (dt > 0) {
    const noticed = Math.abs(x) >= c.winAltNoticeFt;
    const k = (pilot.distracted && !noticed) ? c.winAltKDistracted : c.winAltK;
    x += v * dt;
    v += (-k * x - c.winAltC * v + pilot.winAltW) * dt;
    if (x > maxHighFt) { x = maxHighFt; if (v > 0) v = 0; }
    else if (x < -maxLowFt) { x = -maxLowFt; if (v < 0) v = 0; }
    pilot.winAltErrFt = x;
    pilot.winAltRateFtps = v;
  }
  const safeTarget = Math.max(flareFromFt - hAglFt, Math.max(-maxLowFt, Math.min(maxHighFt, x)));
  const cur = Number.isFinite(pilot.winAltCurrentFt) ? pilot.winAltCurrentFt : 0;
  let next = cur;
  if (dt > 0) {
    const maxDelta = WIN_ALT_SLEW_FTPS * dt;
    next = cur + Math.max(-maxDelta, Math.min(maxDelta, safeTarget - cur));
  }
  next = Math.max(flareFromFt - hAglFt, Math.max(-maxLowFt, Math.min(maxHighFt, next)));
  if (safeTarget === 0 && Math.abs(next) < 1e-6) next = 0;
  pilot.winAltCurrentFt = next;
  return next;
}

/**
 * Integrates one `dt` step of the 2nd-order noise-driven spring-damper lateral track channel around `targetMeanFt`,
 * scales by phase `gain` clamped to `±capFt`, and slews `pilot.latBiasCurrentFt` smoothly at `<= 25 ft/s` (est.)
 * so phase-cap transitions never step. When `!eligible`, resets `latErrFt`/`latRateFtps` and slews cleanly to `0`.
 */
export function stepPilotLateral(pilot, dt, eligible, gain = 1, capFt = MAX_LAT_ERR_FT, targetMeanFt = 0) {
  if (!pilot) return 0;
  const c = SKILL_CONSTS[pilot.skillId];
  if (!c) return 0;
  const cur = Number.isFinite(pilot.latBiasCurrentFt) ? pilot.latBiasCurrentFt : 0;
  let targetLat = 0;
  if (!eligible) {
    pilot.latErrFt = 0;
    pilot.latRateFtps = 0;
    if (cur === 0) return 0;
  } else {
    let x = pilot.latErrFt;
    let v = pilot.latRateFtps;
    if (dt > 0) {
      const dx0 = x - targetMeanFt;
      const noticed = Math.abs(dx0) >= c.latNoticeFt;
      const k = (pilot.distracted && !noticed) ? c.latKDistracted : c.latK;
      x += v * dt;
      v += (-k * (x - targetMeanFt) - c.latC * v + pilot.latW) * dt;
      const stateCap = Math.max(MAX_LAT_ERR_FT, capFt);
      let dx = x - targetMeanFt;
      if (dx > stateCap) { dx = stateCap; x = targetMeanFt + dx; if (v > 0) v = 0; }
      else if (dx < -stateCap) { dx = -stateCap; x = targetMeanFt + dx; if (v < 0) v = 0; }
      pilot.latErrFt = x;
      pilot.latRateFtps = v;
    }
    targetLat = Math.max(-capFt, Math.min(capFt, gain * x));
  }
  if (dt > 0) {
    const maxDelta = LAT_SLEW_FTPS * dt;
    let next = cur + Math.max(-maxDelta, Math.min(maxDelta, targetLat - cur));
    if (targetLat === 0 && Math.abs(next) < 1e-6) next = 0;
    pilot.latBiasCurrentFt = next;
    return next;
  }
  return cur;
}

/**
 * Integrates one `dt` step of the 2nd-order noise-driven spring-damper airspeed channel, scales by `taper`,
 * and slews `pilot.speedBiasCurrentKt` smoothly at `<= 3 kt/s` (est.). When `!eligible`, resets `speedErrKt`/
 * `speedRateKtps` and slews cleanly to `0`.
 */
export function stepPilotSpeed(pilot, dt, eligible, taper = 1) {
  if (!pilot) return 0;
  const c = SKILL_CONSTS[pilot.skillId];
  if (!c) return 0;
  const cur = Number.isFinite(pilot.speedBiasCurrentKt) ? pilot.speedBiasCurrentKt : 0;
  let targetSpd = 0;
  if (!eligible) {
    pilot.speedErrKt = 0;
    pilot.speedRateKtps = 0;
    if (cur === 0) return 0;
  } else {
    let x = pilot.speedErrKt;
    let v = pilot.speedRateKtps;
    if (dt > 0) {
      const noticed = Math.abs(x) >= c.spdNoticeKt;
      const k = (pilot.distracted && !noticed) ? c.spdKDistracted : c.spdK;
      x += v * dt;
      v += (-k * x - c.spdC * v + pilot.speedW) * dt;
      const cap = c.spdCapKt;
      if (x > cap) { x = cap; if (v > 0) v = 0; }
      else if (x < -cap) { x = -cap; if (v < 0) v = 0; }
      pilot.speedErrKt = x;
      pilot.speedRateKtps = v;
    }
    const tScale = Math.max(0, Math.min(1, taper));
    targetSpd = x * tScale;
  }
  if (dt > 0) {
    const maxDelta = SPEED_SLEW_KTPS * dt;
    let next = cur + Math.max(-maxDelta, Math.min(maxDelta, targetSpd - cur));
    if (targetSpd === 0 && Math.abs(next) < 1e-6) next = 0;
    pilot.speedBiasCurrentKt = next;
    return next;
  }
  return cur;
}

/**
 * Draws per-pass spacing perception errors (log-range, closure-rate, and residual blunder tail) ONCE per pass
 * using the pilot's keyed integer counter PRNG (`pilot.passNum`) and holds them until `clearSpacingPassDraws`
 * clears the pass so `0.5 s` polling never biases toward extending (`FPO-D7`, `FPO-F16`, `FPO-F25`).
 */
export function ensureSpacingPassDraws(pilot, seed) {
  if (!pilot) return null;
  if (pilot.spacingDrawn === 1) {
    return {
      rangeErr: pilot.spacingRangeErr,
      closureErr: pilot.spacingClosureErr,
      blunder: pilot.spacingBlunder === 1,
    };
  }
  const prof = Object.hasOwn(PILOT_PROFILES, pilot.skillId) ? PILOT_PROFILES[pilot.skillId] : null;
  if (!prof?.spacing) return null;
  const passNum = pilot.passNum | 0;
  const rawRange = keyedNormal(seed, pilot.callHash, STREAM_ID.SPACING_RANGE, passNum) * prof.spacing.rangeLogSigma;
  pilot.spacingRangeErr = Math.max(-0.75, Math.min(0.75, rawRange));
  const rawClosure = keyedNormal(seed, pilot.callHash, STREAM_ID.SPACING_CLOSURE, passNum) * prof.spacing.closureSigma;
  pilot.spacingClosureErr = Math.max(-0.5, Math.min(0.5, rawClosure));
  const blunderProb = Math.min(0.5, prof.spacing.blunderChance * (pilot.distracted ? PILOT_SHARED.distractedBlunderMult : 1));
  pilot.spacingBlunder = keyedUniform(seed, pilot.callHash, STREAM_ID.SPACING_BLUNDER, passNum) < blunderProb ? 1 : 0;
  pilot.spacingDrawn = 1;
  return {
    rangeErr: pilot.spacingRangeErr,
    closureErr: pilot.spacingClosureErr,
    blunder: pilot.spacingBlunder === 1,
  };
}

/** Clears once-per-pass spacing perception draws at the end of a pass and advances `pilot.passNum` (`FPO-F16`). */
export function clearSpacingPassDraws(pilot) {
  if (!pilot || !pilot.spacingDrawn) return;
  pilot.spacingDrawn = 0;
  pilot.spacingRangeErr = 0;
  pilot.spacingClosureErr = 0;
  pilot.spacingBlunder = 0;
  pilot.passNum += 1;
}

/**
 * Perceived final spacing target `baseSpacingFt * exp(-rangeErr)` computed via algebraic Padé [2/2]
 * (accurate to `~0.0002` across `[-0.75, 0.75]`, zero runtime `Math.exp` cross-engine drift, `FPO-F25`),
 * bounded to `[600, 4500] ft` (`est.`).
 */
export function perceivedSpacingFt(baseSpacingFt, rangeErr) {
  const base = Number.isFinite(baseSpacingFt) ? baseSpacingFt : 2000;
  const r = -(Number.isFinite(rangeErr) ? Math.max(-2, Math.min(2, rangeErr)) : 0);
  const r2 = r * r;
  const expR = (1 + 0.5 * r + r2 / 12) / (1 - 0.5 * r + r2 / 12);
  return Math.max(600, Math.min(4500, base * expR));
}

/**
 * Draws discrete per-lap geometry errors (break along-track, perch along-track, and downwind mean width)
 * ONCE per lap keyed by `(seed, callHash, streamId, pilot.lapNum | 0)` and holds them until `advancePilotLap`
 * resets the lap (`FPO-D9`, `FPO-F19`, `FPO-F20`, `FPO-F21`, `FPO-F25`).
 */
export function ensureLapGeometryDraws(pilot, seed) {
  if (!pilot) return null;
  if (pilot.lapDrawn === 1) {
    return {
      breakErrFt: pilot.breakErrFt,
      perchErrFt: pilot.perchErrFt,
      dwWidthErrFt: pilot.dwWidthErrFt,
    };
  }
  const prof = Object.hasOwn(PILOT_PROFILES, pilot.skillId) ? PILOT_PROFILES[pilot.skillId] : null;
  if (!prof?.geom || !prof?.lat) return null;
  const lapNum = pilot.lapNum | 0;
  pilot.breakErrFt = Math.max(-1800, Math.min(1800, keyedNormal(seed, pilot.callHash, STREAM_ID.BREAK, lapNum) * prof.geom.breakSigmaFt));
  pilot.perchErrFt = Math.max(-800, Math.min(1500, keyedNormal(seed, pilot.callHash, STREAM_ID.PERCH, lapNum) * prof.geom.perchSigmaFt));
  pilot.dwWidthErrFt = Math.max(-400, Math.min(400, keyedNormal(seed, pilot.callHash, STREAM_ID.DW_WIDTH, lapNum) * prof.lat.dwWidthSigmaFt));
  pilot.lapDrawn = 1;
  return {
    breakErrFt: pilot.breakErrFt,
    perchErrFt: pilot.perchErrFt,
    dwWidthErrFt: pilot.dwWidthErrFt,
  };
}

/** Resets per-lap discrete geometry draws and unstable approach flags on lap completion/abort and advances `pilot.lapNum` (`FPO-D9`, `TR-258`). */
export function advancePilotLap(pilot) {
  if (!pilot) return;
  pilot.unstableCheckedWin = 0;
  pilot.unstableCheckedShort = 0;
  if (pilot.lapDrawn || pilot.pilotBreakDone || pilot.pilotPerchDone) {
    pilot.lapDrawn = 0;
    pilot.breakErrFt = 0;
    pilot.perchErrFt = 0;
    pilot.dwWidthErrFt = 0;
    pilot.pilotBreakDone = 0;
    pilot.pilotPerchDone = 0;
    pilot.lapNum = (pilot.lapNum | 0) + 1;
  }
}
