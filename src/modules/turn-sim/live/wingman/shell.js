// Shared per-wingman shell & two-way controller hand-over (Step 12.6, TS-260, the owner's ruling Option A).
// Where it fits: owns the persistent per-wingman state carried across every mode transition (close formation,
// fighting wing, and external planned/fluid steps): shared sight history (`sightBuf`), point-mass state (`st`),
// unified speed-brake arbiter (`brakeArbiter`), guard/picker snapshots, and last commanded output (`lastOutput`).
// Exports: SIGHT_BUF_MAX, createWingmanShell, resetWingmanShell, recordExternalStep, syncShellWithLaw,
// stepWingmanShell, handOver.
// Does not: step Lead, write aircraft display poses (wingman.js applyTo), or own scenario/formation state (formation.js).
//
// Frames and signs as perception.js, wingman.js, and fighting-wing.js: feet, seconds, degrees, G; x east, y north,
// z up. Every function is pure and returns a new immutable shell without mutating its inputs.
import { leadStateOf } from '../fluid-lead.js';
import { len3, scale3 } from '../attitude.js';
import { FW_WING } from '../wing-moves.js';
import { seenOf, pushSightSample } from './perception.js';
import { startFrom, withChange, stepWingman } from './wingman.js';
import { startFwWing, stepFwWingman } from './fighting-wing.js';

/** Sight history capacity (frames at 20 Hz): covers 0.4 s FW delay plus analysis `--extra-delay` up to 1.0 s. */
export const SIGHT_BUF_MAX = 32;

/** Builds a normalized last-output snapshot from a point-mass state and optional aircraft power state. */
function outputFromState(st, wingAc = null) {
  if (!st) return null;
  const stage = wingAc?.power?.stage ?? null;
  const boards = Boolean(stage === 'boards' || stage === 'idleBoards' || stage?.includes?.('boards'));
  const g = st.g ?? 1;
  return {
    lift: st.bodyUp ? scale3(st.bodyUp, g) : null,
    throttle: st.eng?.thr ?? null,
    boards,
    g,
  };
}

/** Extracts a normalized last-output snapshot from a close or fighting-wing law state. */
function outputFromLaw(mode, lawState, fallback = null) {
  if (lawState?.lastOutput) return lawState.lastOutput;
  if (mode === 'fw' && lawState?.cmdGDrag) {
    const lift = lawState.cmdGDrag.lift ?? null;
    return {
      lift,
      throttle: lawState.cmdGDrag.throttle ?? lawState.st?.eng?.thr ?? null,
      boards: Boolean(lawState.cmdGDrag.boards),
      g: lawState.cmdGDrag.g ?? (lift ? len3(lift) : (lawState.st?.g ?? 1)),
    };
  }
  return fallback ?? outputFromState(lawState?.st);
}

/**
 * Creates a fresh per-wingman shell in `'external'`, `'close'`, or `'fw'` mode from the current aircraft pose.
 */
export function createWingmanShell(
  wingAc,
  refSt,
  {
    blockFt,
    mode = 'external',
    key = 'echelon',
    side = -1,
    targetSide = null,
    moveOut = null,
    fwRejoin = null,
    openOutLab = null,
    stationMode = 'fw',
    labState = 'abeam',
    labSpacingFt = 5000,
    labTurn = null,
    pilotBias = null,
    config = null,
    densityAltOffsetFt = 0,
    analysis = null,
  } = {},
) {
  const st = leadStateOf(wingAc, blockFt, densityAltOffsetFt);
  let sightBuf = refSt ? [{ ref: seenOf(refSt), own: seenOf(st) }] : [];
  let brakeArbiter = null;
  let guard = null;
  let picker = null;
  let lastOutput = outputFromState(st, wingAc);
  let close = null;
  let fw = null;

  if (mode === 'close') {
    close = startFrom(wingAc, refSt, { blockFt, key, side, st, pilotBias, config, densityAltOffsetFt });
    sightBuf = [...close.per.buf];
    brakeArbiter = close.brakeArbiter ?? null;
    lastOutput = outputFromLaw('close', close, lastOutput);
  } else if (mode === 'fw') {
    fw = startFwWing(wingAc, refSt, {
      blockFt,
      targetSide: targetSide ?? side,
      moveOut,
      rejoin: fwRejoin,
      openOutLab,
      stationMode,
      labState,
      labSpacingFt,
      labTurn,
      pilotBias,
      st,
      analysis,
    });
    sightBuf = [...fw.sight.buf];
    brakeArbiter = fw.brakeArbiter ?? null;
    guard = fw.guard ?? null;
    picker = fw.picker ?? null;
    lastOutput = outputFromLaw('fw', fw, lastOutput);
  }

  return {
    id: wingAc?.id ?? 2,
    mode,
    stationMode: mode === 'fw' ? (fw?.stationMode ?? 'fw') : mode,
    blockFt,
    sightBuf,
    st,
    brakeArbiter,
    guard,
    picker,
    lastOutput,
    close,
    fw,
    pilotBias: fw?.pilotBias ?? close?.pilotBias ?? pilotBias ?? null,
    analysis,
  };
}

/**
 * Updates the active pilot bias on the shared shell and active law state (Step 12.9, TS-264).
 */
export function withShellPilotBias(shell, pilotBias) {
  if (!shell) return shell;
  return {
    ...shell,
    pilotBias: pilotBias ?? null,
    ...(shell.fw ? { fw: { ...shell.fw, pilotBias: pilotBias ?? null } } : {}),
    ...(shell.close ? { close: { ...shell.close, pilotBias: pilotBias ?? null } } : {}),
  };
}

/**
 * Resets a wingman shell cleanly from current poses (for resets and Debug teleports — never carries stale pre-teleport sight history).
 */
export function resetWingmanShell(wingAc, refSt, opts = {}) {
  return createWingmanShell(wingAc, refSt, opts);
}

/**
 * Keeps the shell's shared sight history and last-output snapshot warm during external planned moves, fluid sessions, or idle holds.
 */
export function recordExternalStep(shell, wingAc, refSt, { densityAltOffsetFt = 0 } = {}) {
  const st = leadStateOf(wingAc, shell.blockFt, densityAltOffsetFt);
  const sightBuf = refSt
    ? pushSightSample(shell.sightBuf, seenOf(refSt), seenOf(st), SIGHT_BUF_MAX)
    : (shell.sightBuf ?? []);
  const lastOutput = outputFromState(st, wingAc);
  return {
    ...shell,
    mode: 'external',
    stationMode: 'external',
    close: null,
    fw: null,
    st,
    sightBuf,
    lastOutput,
  };
}

/**
 * Synchronizes the shell from a freshly stepped or updated `'close'` or `'fw'` law state (e.g. after `withPlace`,
 * `withChange`, `withFwSide`, `withFwStation`, `clearFwStation`, `withFwRejoin`, `handOver`, or a simulation step).
 * Uses the law's own time-aligned sight tail so `ref` and `own` in `sightBuf` never skew by one step after stepping.
 */
export function syncShellWithLaw(shell, mode, lawState, refSt = null) {
  if (!lawState) return shell;
  const lawBuf = mode === 'fw' ? lawState.sight?.buf : lawState.per?.buf;
  const maxLen = Math.max(SIGHT_BUF_MAX, lawBuf?.length ?? 0);
  let sightBuf = Array.isArray(shell.sightBuf) ? shell.sightBuf : [];
  if (Array.isArray(lawBuf) && lawBuf.length) {
    if (sightBuf.length < lawBuf.length) {
      sightBuf = lawBuf.slice(-maxLen);
    } else {
      const tail = lawBuf[lawBuf.length - 1];
      sightBuf = pushSightSample(sightBuf, tail.ref, tail.own, maxLen);
    }
  } else if (refSt && lawState.st) {
    sightBuf = pushSightSample(sightBuf, seenOf(refSt), seenOf(lawState.st), maxLen);
  }
  return {
    ...shell,
    mode,
    stationMode: mode === 'fw' ? (lawState?.stationMode ?? 'fw') : mode,
    sightBuf,
    st: lawState.st ?? shell.st,
    brakeArbiter: lawState.brakeArbiter ?? shell.brakeArbiter,
    guard: mode === 'fw' ? (lawState.guard ?? shell.guard) : shell.guard,
    picker: mode === 'fw' ? (lawState.picker ?? shell.picker) : shell.picker,
    lastOutput: outputFromLaw(mode, lawState, shell.lastOutput),
    close: mode === 'close' ? lawState : null,
    fw: mode === 'fw' ? lawState : null,
    pilotBias: lawState.pilotBias !== undefined ? lawState.pilotBias : (shell.pilotBias ?? null),
  };
}

/**
 * Steps the active wingman law (`'fw'` or `'close'`) by one 20 Hz step and synchronizes the shared shell.
 * Returns `{ shell, trace }`.
 */
export function stepWingmanShell(shell, refSt, opts = null) {
  if (shell?.mode === 'fw' && shell.fw) {
    const r = stepFwWingman(shell.fw, refSt, opts);
    return { shell: syncShellWithLaw(shell, 'fw', r.w, refSt), trace: r.trace };
  }
  if (shell?.mode === 'close' && shell.close) {
    const r = stepWingman(shell.close, refSt, opts);
    return { shell: syncShellWithLaw(shell, 'close', r.w, refSt), trace: r.trace };
  }
  return { shell, trace: null };
}

/**
 * Single two-way controller hand-over entry point between `'close'`, `'fw'`, and `'external'` modes (Step 12.6, TS-260 Option A).
 * Preserves point-mass state (`st`), shared sight history (`sightBuf`), unified speed-brake arbiter (`brakeArbiter`),
 * active pilot bias (`pilotBias`), and previous lift/throttle output across every live transition.
 */
export function handOver(
  shell,
  toMode,
  {
    wingAc = null,
    refSt = null,
    key = 'echelon',
    side = null,
    targetSide = null,
    places = null,
    rejoin = false,
    fwRejoin = null,
    openOutLab = null,
    moveOut = null,
    stationMode = 'fw',
    labState = 'abeam',
    labSpacingFt = 5000,
    labTurn = null,
    pilotBias = undefined,
    crossFadeSec = null,
    config = null,
    densityAltOffsetFt = 0,
  } = {},
) {
  const effBias = pilotBias !== undefined ? pilotBias : (shell.pilotBias ?? null);
  if (toMode === 'external') {
    const st = wingAc ? leadStateOf(wingAc, shell.blockFt, densityAltOffsetFt) : shell.st;
    const sightBuf = refSt && st
      ? pushSightSample(shell.sightBuf, seenOf(refSt), seenOf(st), SIGHT_BUF_MAX)
      : (shell.sightBuf ?? []);
    return {
      ...shell,
      mode: 'external',
      stationMode: 'external',
      close: null,
      fw: null,
      pilotBias: effBias,
      st,
      sightBuf,
      brakeArbiter: null,
    };
  }

  if (toMode === 'close') {
    const fromFw = shell.mode === 'fw' && Boolean(shell.fw);
    const st = fromFw
      ? shell.fw.st
      : (wingAc ? leadStateOf(wingAc, shell.blockFt, densityAltOffsetFt) : shell.st);
    const brakeArbiter = fromFw ? (shell.fw.brakeArbiter ?? shell.brakeArbiter) : null;
    const seedBuf = shell.sightBuf?.length ? shell.sightBuf : null;
    const w0 = startFrom(wingAc ?? {}, refSt, {
      blockFt: shell.blockFt,
      key,
      side: side || 1,
      st,
      seedBuf,
      brakeArbiter,
      pilotBias: effBias,
      config,
      densityAltOffsetFt,
    });
    let w = w0;
    if (places?.length) {
      const fromLift = fromFw ? (shell.fw.lastOutput?.lift ?? shell.fw.cmdGDrag?.lift ?? shell.lastOutput?.lift) : undefined;
      const fromThrottle = fromFw ? (shell.fw.lastOutput?.throttle ?? shell.fw.st?.eng?.thr ?? shell.lastOutput?.throttle) : undefined;
      w = withChange(w0, places, key, {
        rejoin: Boolean(rejoin),
        ...(fromFw ? { fromLift, fromThrottle } : {}),
      });
    }
    return syncShellWithLaw(shell, 'close', w, null);
  }

  if (toMode === 'fw') {
    const fromClose = shell.mode === 'close' && Boolean(shell.close);
    const st = fromClose
      ? shell.close.st
      : (wingAc ? leadStateOf(wingAc, shell.blockFt, densityAltOffsetFt) : shell.st);
    const brakeArbiter = fromClose ? (shell.close.brakeArbiter ?? shell.brakeArbiter) : null;
    const seedBuf = shell.sightBuf?.length ? shell.sightBuf : null;
    const fromLift = fromClose
      ? (shell.close.lastOutput?.lift ?? shell.lastOutput?.lift ?? scale3(st.bodyUp, st.g ?? 1))
      : null;
    const fromThrottle = fromClose
      ? (shell.close.lastOutput?.throttle ?? shell.lastOutput?.throttle ?? st.eng?.thr ?? null)
      : null;
    const effFadeSec = crossFadeSec != null ? crossFadeSec : (fromClose ? FW_WING.handOver.closeToFwSec : 0);
    const shapedG = fromClose && fromLift ? len3(fromLift) : (st.g ?? 1);
    const w = startFwWing(wingAc ?? {}, refSt, {
      blockFt: shell.blockFt,
      targetSide: targetSide ?? side,
      moveOut,
      rejoin: fwRejoin,
      openOutLab,
      stationMode,
      labState,
      labSpacingFt,
      labTurn,
      pilotBias: effBias,
      st,
      seedBuf,
      brakeArbiter,
      shapedG,
      fromLift,
      fromThrottle,
      crossFadeSec: effFadeSec,
      analysis: shell.analysis,
    });
    return syncShellWithLaw(shell, 'fw', w, null);
  }

  return shell;
}
