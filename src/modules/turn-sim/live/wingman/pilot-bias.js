// Two-ship training errors as a live pilot aim & cue bias (Step 12.9, TS-264, Ruling 9; the review §7, TS-52, TS-62, TS-96).
// Where it fits: stored on the per-wingman shell (`state.wingmen[2].pilotBias`, shell.js), stepped inside fighting-wing.js
// and wingman.js, read by stations/line-abreast.js, techniques/lab-turns.js, stations/trail-cone.js, and wingman.js.
// Exports: ZERO_BIAS, createPilotBias, activateFixOnManoeuvre, consumeTurnTimingBias, stepPilotBias, effectiveAxisBias,
// hasUnfixedBias, isBubbleExempt.
// Does not: alter perception.js (guard always sees the unbiased picture), modify Lead, or override the always-on 33.4 ft
// physical collision barrier (separation.js / deconflict).
//
// Signs match errors.js resolveErrors: foreFt (+ ahead), spacingFt (+ wide), heightFt (+ high), speedKias (+ fast),
// timingSec (+ late, - early). Pure functions; every transition returns a new immutable object.
import { STEP_SEC } from '../flight.js';
import { FW_WING } from '../wing-moves.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);

const DEFAULT_TOOLS = Object.freeze({ geometry: true, vertical: true, lateral: true, speed: true });

export const ZERO_BIAS = Object.freeze({
  active: false,
  mode: 'none',
  response: 'fix',
  foreFt: 0,
  spacingFt: 0,
  heightFt: 0,
  speedKias: 0,
  timingSec: 0,
  tools: DEFAULT_TOOLS,
  geometryFix: false,
  verticalFix: false,
  lateralFix: false,
  speedFix: false,
  bubbleExemptWeight: 0,
  bubbleExempt: false,
});

function normalizeTools(tools) {
  return {
    geometry: tools?.geometry !== false,
    vertical: tools?.vertical !== false,
    lateral: tools?.lateral !== false,
    speed: tools?.speed !== false,
  };
}

function targetAxesFor(mode, initial, tools) {
  if (mode !== 'fix') return { ...initial };
  return {
    foreFt: tools.speed ? 0 : initial.foreFt,
    spacingFt: tools.lateral ? 0 : initial.spacingFt,
    heightFt: tools.vertical ? 0 : initial.heightFt,
    speedKias: tools.speed ? 0 : initial.speedKias,
    // Timing error lands on the roll-in once (consumed at turn start), never erased before the turn starts.
    timingSec: initial.timingSec,
  };
}

function slewToward(cur, target, maxStep) {
  if (maxStep <= 0) return target;
  const d = target - cur;
  if (Math.abs(d) <= maxStep) return target;
  return cur + Math.sign(d) * maxStep;
}

/**
 * Builds an immutable live pilot-bias state from resolved training errors (errors.js resolveErrors)
 * and Fix tools (errors.js resolveFixTools), or null when no error is active.
 */
export function createPilotBias(errorSpec, tools = null) {
  if (!errorSpec) return null;
  const normTools = normalizeTools(tools);
  const initial = {
    foreFt: Number(errorSpec.foreFt) || 0,
    spacingFt: Number(errorSpec.spacingFt) || 0,
    heightFt: Number(errorSpec.heightFt) || 0,
    speedKias: Number(errorSpec.speedKias) || 0,
    timingSec: Number(errorSpec.timingSec) || 0,
  };
  const response = errorSpec.response === 'reference' ? 'reference' : 'fix';
  const mode = response === 'reference' ? 'hold' : (errorSpec.fixNow ? 'fix' : 'wait');
  const target = targetAxesFor(mode, initial, normTools);
  return {
    active: true,
    mode,
    response,
    tools: normTools,
    initial,
    target,
    current: { ...initial },
    bubbleExemptWeight: 1,
    fadeElapsedSec: 0,
  };
}

/**
 * Transitions a `'wait'` pilot bias into `'fix'` when a manoeuvre or formation change is pressed with Smart wingman ON,
 * setting ticked Fix-tool axes' targets to 0 while keeping unticked axes held at their initial error (Option A, TS-264).
 * When `clearAll` is true (e.g. changing to a brand new formation via rejoin / into-lab), clears all axes cleanly.
 */
export function activateFixOnManoeuvre(bias, { clearAll = false } = {}) {
  if (!bias?.active) return bias ?? null;
  if (!clearAll && bias.response === 'reference') return bias;
  const nextTools = clearAll ? DEFAULT_TOOLS : bias.tools;
  const nextTarget = clearAll
    ? { foreFt: 0, spacingFt: 0, heightFt: 0, speedKias: 0, timingSec: 0 }
    : targetAxesFor('fix', bias.initial, nextTools);
  return {
    ...bias,
    mode: 'fix',
    target: nextTarget,
    fadeElapsedSec: 0,
  };
}

/**
 * Clears one-shot roll-in timing bias after a Smart-ON turn consumes it so subsequent turns do not re-inject the timing mistake.
 */
export function consumeTurnTimingBias(bias) {
  if (!bias?.active || !bias.initial.timingSec) return bias ?? null;
  if (bias.response === 'reference') return bias;
  return {
    ...bias,
    initial: { ...bias.initial, timingSec: 0 },
    target: { ...bias.target, timingSec: 0 },
    current: { ...bias.current, timingSec: 0 },
  };
}

/**
 * True while any position/height/speed bias target or slewed value remains non-zero.
 */
export function hasUnfixedBias(bias) {
  if (!bias?.active) return false;
  const c = bias.current;
  const t = bias.target;
  return (
    Math.abs(c.foreFt) > 1 ||
    Math.abs(c.spacingFt) > 1 ||
    Math.abs(c.heightFt) > 1 ||
    Math.abs(c.speedKias) > 0.1 ||
    Math.abs(t.foreFt) > 1 ||
    Math.abs(t.spacingFt) > 1 ||
    Math.abs(t.heightFt) > 1 ||
    Math.abs(t.speedKias) > 0.1
  );
}

/**
 * Advances pilot-bias slew and Ruling 9 bubble-exemption weight by one dt step without mutating inputs.
 * Returns null/bias unchanged when inactive so error-off runs remain bit-identical.
 */
export function stepPilotBias(bias, dt = STEP_SEC, slantFt = Infinity) {
  if (!bias?.active) return bias ?? null;
  const fadeSec = Math.max(FW_WING.bias?.fadeSec ?? 1.5, 0.1);
  const restoreSlantFt = FW_WING.bias?.bubbleRestoreSlantFt ?? 540;
  const frac = clamp01(dt / fadeSec);
  const stepAxis = (cur, tgt, init) => {
    const span = Math.max(Math.abs(init), Math.abs(cur - tgt), 1);
    return slewToward(cur, tgt, span * frac);
  };
  const nextCurrent = {
    foreFt: stepAxis(bias.current.foreFt, bias.target.foreFt, bias.initial.foreFt),
    spacingFt: stepAxis(bias.current.spacingFt, bias.target.spacingFt, bias.initial.spacingFt),
    heightFt: stepAxis(bias.current.heightFt, bias.target.heightFt, bias.initial.heightFt),
    speedKias: stepAxis(bias.current.speedKias, bias.target.speedKias, bias.initial.speedKias),
    timingSec: bias.target.timingSec,
  };
  const nextBias = {
    ...bias,
    current: nextCurrent,
    fadeElapsedSec: bias.mode === 'fix' ? (bias.fadeElapsedSec ?? 0) + dt : 0,
  };
  const stillExempt =
    nextBias.mode !== 'fix' ||
    hasUnfixedBias(nextBias) ||
    (Number.isFinite(slantFt) && slantFt < restoreSlantFt);
  const targetExempt = stillExempt ? 1 : 0;
  const bubbleExemptWeight = slewToward(bias.bubbleExemptWeight ?? 1, targetExempt, dt / fadeSec);
  return {
    ...nextBias,
    bubbleExemptWeight,
  };
}

/**
 * Extracts flat effective bias values for station generators, techniques, and guards.
 * Always returns ZERO_BIAS when bias is null or inactive.
 */
export function effectiveAxisBias(bias) {
  if (!bias?.active) return ZERO_BIAS;
  const fixing = bias.mode === 'fix';
  const tools = bias.tools ?? DEFAULT_TOOLS;
  const bubbleExemptWeight = clamp01(bias.bubbleExemptWeight ?? 1);
  return {
    active: true,
    mode: bias.mode,
    response: bias.response,
    foreFt: bias.current?.foreFt ?? 0,
    spacingFt: bias.current?.spacingFt ?? 0,
    heightFt: bias.current?.heightFt ?? 0,
    speedKias: bias.current?.speedKias ?? 0,
    timingSec: bias.current?.timingSec ?? 0,
    tools,
    geometryFix: fixing && Boolean(tools.geometry),
    verticalFix: fixing && Boolean(tools.vertical),
    lateralFix: fixing && Boolean(tools.lateral),
    speedFix: fixing && Boolean(tools.speed),
    bubbleExemptWeight,
    bubbleExempt: bubbleExemptWeight > 0.5,
  };
}

/** True while Ruling 9 training-error bubble exemption is active (only 33.4 ft collision barrier holds). */
export function isBubbleExempt(bias) {
  return Boolean(bias?.active && (bias.bubbleExemptWeight ?? 1) > 0.5);
}
