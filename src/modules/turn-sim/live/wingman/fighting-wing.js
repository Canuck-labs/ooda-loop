// The fighting wing / tactical wingman, one step (B5, Step 12.8; spec 7e, TS-233, TS-234, TS-238, TS-241, TS-244, TS-245, TS-262):
// what he sees, his phase and case, the station generator's normal reference (stations/trail-cone.js in 'fw',
// stations/line-abreast.js in 'lab'), the techniques (T1-T8, rejoins, LAB turns), the steering, vertical and speed loops,
// the separation guard, the lift and the power, flown on the same point mass as Lead's (fluid-lead.js stepLead).
// Where it fits: formation.js starts him (startFwWing), swaps his station side live (withFwSide), commands live LAB turns
// and stations (withLabTurn, clearLabTurn, withLabStation, clearLabStation), steps him (stepFwWingman) when #2 flies
// tactical formation or moves out from close formation, and checks settledInFwCone / settledInLab; tools/fw-rig.mjs flies
// the same law on its own (setFwAnalysis).
// Exports: setFwAnalysis, startFwWing, withFwSide, withFwStation, clearFwStation, withFwRejoin, withOpenOutLab, withLabTurn, clearLabTurn, withLabStation, clearLabStation, stepFwWingman, liftWithin, settledInFwCone, settledInLab, settledOpenOutLab.
// Does not: work out what he sees (perception.js), build station references (stations/), pick his phase, case or technique
// (supervisor.js, techniques/), run the guard's search (separation.js), blend references (fw-reference.js) or shape G onset (shaper.js).
// Numbers: wing-moves.js FW_WING and FW_SEE.
//
// Each 0.05 s step:
//  1. B02 (perception.js seeFw): Lead seen 0.4 s late, carried forward 0.4 s on his seen turn and roll (S01-S05b); his own state now (S08-S12).
//  2. B03 (supervisor.js fwJob): phase weights S21 { level, entry, turning, exit } and the latched case S22.
//  3. B07 + B05 (stations/trail-cone.js in 'fw', stations/line-abreast.js in 'lab'): range loop (S28-S30, S27g) and normal reference (S25).
//  4. B04, B06 (supervisor.js stepFwPicker, techniques/): one technique at a time (filtered by stationMode) -> blend weight S23 and its reference S26.
//  5. B08 (fw-reference.js blendFwReferences): S25 and S26 blended -> S27a-S27g (plus optional continuous roll/climb/targetKias/torque/boards fields).
//  6. B09 (steerFromRef): turn rate S31; B10 (verticalFromRef): vertical G S32.
//  7. B12 (separation.js stepFwGuard): limits-only barrier (always-on 33.4 ft collision surface + continuous bubbleWeight 500 ft bubble) outputting pure bounds on S31, S32, and S33 (S35-S41, TS-261).
//  8. B13 (liftWithin): clips S31/S32 in one place and composes lift, climb giving way first, then the 1 G hold, then the turn (S42-S44).
//  9. B14 (shaper.js shapeFwLift): G onset by urgency (S45); B11 (powerFromRef): throttle clipped to maxThrottle (S33) and speed brake (S34); stepLead.
import { DEG, wrapDeg180 as wrapDeg } from '../../../../core/angles.js';
import { G_FTPS2, KT_TO_FTPS } from '../../../../core/units.js';
import { softMin } from '../../../../core/flight-math.js';
import { gAndBankForLift } from '../../../../core/point-mass.js';
import { iasToTasKt, dragPerWeight, thrustPerWeight, shakerG, stallLimitG } from '../../../../core/t6-performance.js';
import { STEP_SEC } from '../flight.js';
import { leadStateOf, stepLead } from '../fluid-lead.js';
import { throttleFor, throttleAtTorque } from '../power.js';
import { ROLL } from '../rates.js';
import { KIAS_LAB } from '../tuning.js';
import { FW_SEE, FW_WING } from '../wing-moves.js';
import { add3, sub3, scale3, cross3, unit3, perp3, dot3, len3 } from '../attitude.js';
import { seenOf, startFwSight, seeFw } from './perception.js';
import { startFwJob, setFwJobSide, fwJob, startFwPicker, stepFwPicker } from './supervisor.js';
import { startFwGuard, stepFwGuard } from './separation.js';
import { blendFwReferences } from './fw-reference.js';
import { shapeFwLift } from './shaper.js';
import { trailConeStation } from './stations/trail-cone.js';
import { lineAbreastStation } from './stations/line-abreast.js';
import {
  brakingCapacities,
  neededDecelFtps2,
  walkingPaceFtps,
  rejoinStopBufferFt,
  rejoinClosureFtps,
  continuousTorqueFloorPct,
  startBrakeArbiter,
  stepBrakeArbiter,
} from './energy.js';
import { stepPilotBias } from './pilot-bias.js';

const W = FW_WING;
const Z = Object.freeze({ x: 0, y: 0, z: 1 });
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x ?? 0, 0, 1);
const smoothstep = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

// Analysis only (plan T29m part 2: tools/formation-gauge.mjs --extra-delay and --delay-mode, tools/fw-rig.mjs): never set
// in flying, so with the defaults every step flies exactly as before.
let ANALYSIS = { extraDelaySec: 0, delayMode: 'lead', probe: null };
/** Set the analysis options for wingmen started from now on (the gauge's flags, the rig); setFwAnalysis() restores flying. */
export function setFwAnalysis(a = {}) {
  ANALYSIS = { extraDelaySec: a.extraDelaySec ?? 0, delayMode: a.delayMode ?? 'lead', probe: a.probe ?? null };
}
const probeAt = (w, at) => (w.probe && w.probe.at === at ? w.probe.fn(w.t) : 0);
const vec = (a) => (a ? { x: a[0], y: a[1], z: a[2] } : null);

/**
 * Preserves picker history (cooldowns, cue dwell memory, outgoing reference, blend weights, and active xfer) across
 * mid-flight commands (C5, TS-260) while clearing only the active technique run fields so the next technique cross-fades
 * bumplessly via stepFwPicker's xferFrom or fades out smoothly if none cues.
 */
function carryPickerForCommand(p0, clearCooldownId = null, { aborted = false } = {}) {
  if (!p0) return startFwPicker();
  const cooldowns = { ...(p0.cooldowns ?? {}) };
  if (clearCooldownId) delete cooldowns[clearCooldownId];
  return {
    ...startFwPicker(),
    cooldowns,
    assessMem: { ...(p0.assessMem ?? {}) },
    srcId: p0.srcId ?? null,
    lastRef: p0.lastRef ?? p0.techRef ?? null,
    techRef: p0.techRef ?? null,
    weight: p0.weight ? { ...p0.weight } : { path: 0, height: 0 },
    xferFrom: p0.xferFrom ?? null,
    xfer: p0.xfer ? { ...p0.xfer } : { path: 1, height: 1 },
    xferFast: false,
    activeId: null,
    state: null,
    runSec: 0,
    aborted: Boolean(aborted),
    exitLeadOmegaRadps: null,
    exitOmegaFfRadps: null,
  };
}

/**
 * The fighting wing wingman's state from his aircraft (flight.js fields; velFtps and accFtps2 when a manoeuvre handed them
 * over) and the aircraft he flies off (refSt: stepLead's or leadStateOf's).
 * opts: { blockFt, targetSide (+1 left, -1 right, or null), moveOut ({ fromKey, fromSide, side } or null), rejoin (B4 descriptor or null),
 * stationMode ('fw' | 'lab'), labState ('abeam' | 'trail' | 'lead'), labSpacingFt (default 5000), labTurn (null or descriptor),
 * st, seedBuf, brakeArbiter, guard, picker, shapedG, fromLift, fromThrottle, crossFadeSec, analysis }.
 */
export function startFwWing(
  aircraft,
  refSt,
  {
    blockFt,
    targetSide = null,
    moveOut = null,
    rejoin = null,
    openOutLab = null,
    stationMode = 'fw',
    labState = 'abeam',
    labSpacingFt = 5000,
    labTurn = null,
    pilotBias = null,
    st: givenSt = null,
    seedBuf = null,
    brakeArbiter = null,
    guard = null,
    picker = null,
    shapedG = null,
    fromLift = null,
    fromThrottle = null,
    crossFadeSec = 0,
    analysis = null,
  } = {},
) {
  const effAnalysis = analysis ?? ANALYSIS;
  const st = givenSt ?? leadStateOf(aircraft, blockFt);
  const sight = startFwSight(seenOf(refSt), seenOf(st), {
    ownAcc: vec(aircraft.accFtps2),
    g: refSt.g ?? 1,
    ...(seedBuf ? { seedBuf } : {}),
    ...(effAnalysis?.extraDelaySec ? { extraSec: effAnalysis.extraDelaySec } : {}),
    ...(effAnalysis?.delayMode === 'picture' ? { picture: true } : {}),
  });
  const first = seeFw(sight, seenOf(refSt), seenOf(st)).seen;
  const rejoinSide = rejoin?.turnSide || rejoin?.sTo || null;
  const openSide = openOutLab?.side === 1 || openOutLab?.side === -1 ? openOutLab.side : null;
  const effectiveSide = moveOut?.side === 1 || moveOut?.side === -1 ? moveOut.side : (openSide ?? rejoinSide ?? targetSide);
  const moveOutState = moveOut
    ? {
        fromKey: moveOut.fromKey ?? null,
        fromSide: moveOut.fromSide ?? first.levelSide ?? -1,
        side: moveOut.side === 1 ? 1 : -1,
        ...(moveOut.intoLab ? { intoLab: true } : {}),
      }
    : null;
  const openOutLabState = openOutLab
    ? {
        side: openOutLab.side === 1 ? 1 : -1,
        spacingFt: Number.isFinite(Number(openOutLab.spacingFt)) && Number(openOutLab.spacingFt) > 0
          ? Number(openOutLab.spacingFt)
          : 5000,
      }
    : null;
  const effArbiter = brakeArbiter ?? startBrakeArbiter();
  const effShapedG = shapedG ?? (st.g ?? 1);
  const handOver =
    crossFadeSec > 0 && (fromLift || fromThrottle != null)
      ? { t: 0, sec: crossFadeSec, lift0: fromLift, throttle0: fromThrottle }
      : null;
  return {
    st,
    sight,
    guard: guard ?? startFwGuard(),
    job: startFwJob(first, effectiveSide),
    picker: picker ?? startFwPicker(),
    stationMode: stationMode === 'lab' ? 'lab' : 'fw',
    labState: labState === 'trail' || labState === 'lead' ? labState : 'abeam',
    labSpacingFt: Number.isFinite(Number(labSpacingFt)) && Number(labSpacingFt) > 0 ? Number(labSpacingFt) : 5000,
    labTurn: labTurn ? { ...labTurn } : null,
    labRecover220: false,
    pilotBias: pilotBias ?? null,
    moveOut: moveOutState,
    openOutLab: openOutLabState,
    rejoin: rejoin ? { ...rejoin } : null,
    rejoinCaptureReady: false,
    rejoinCaptureSide: null,
    sideSwap: null,
    customStation: null,
    lastConeNose: null,
    lastLabRel: null,
    blockFt,
    t: 0,
    offFt: 0, // neutral trace field (circle offset d_cmd retired in TS-245)
    dropLowFt: 0, // B05 slewed continuous drop-low-inside offset (ft, >= 0, D24)
    brakeArbiter: effArbiter, // B11 unified speed-brake arbiter state (Step 12.4)
    shapedG: effShapedG, // B14 urgency shaper's slewed G command
    handOver,
    lastOutput: {
      lift: fromLift ?? scale3(st.bodyUp, st.g ?? 1),
      throttle: fromThrottle ?? (st.eng?.thr ?? null),
      boards: Boolean(effArbiter?.on),
      g: effShapedG,
    },
    lastWideTurnInWeight: 0,
    lastChiOwnDeg: 0,
    lastChiWantedDeg: 0,
    lastSeen: first,
    ...(effAnalysis?.probe ? { probe: effAnalysis.probe } : {}),
    ...(effAnalysis?.delayMode === 'picture' ? { picture: true } : {}),
  };
}

/**
 * Updates an existing fighting-wing wingman state for a live 2-ship Station Left / Right side-swap (TS-244)
 * onto side (+1 left, -1 right) without resetting w.st or w.sight.
 */
export function withFwSide(w, side) {
  if (!w) return w;
  const targetSide = side === 1 ? 1 : -1;
  const job = setFwJobSide(w.job, targetSide);
  const s = w.lastSeen;
  if (s && s.slant < W.movingOut.retractSlantFt) {
    return {
      ...w,
      job,
      picker: carryPickerForCommand(w.picker, 'moving-out'),
      moveOut: {
        fromKey: w.moveOut?.fromKey ?? null,
        fromSide: s.levelSide ?? -targetSide,
        side: targetSide,
      },
      openOutLab: null,
      sideSwap: null,
      customStation: null,
    };
  }
  const alreadyThere =
    !w.sideSwap &&
    Boolean(s) &&
    s.levelSide === targetSide &&
    s.slant >= W.sideSwap.doneSlantFt[0] &&
    s.slant <= W.sideSwap.doneSlantFt[1] &&
    s.sweepDeg >= W.sideSwap.doneSweepDeg[0] &&
    s.sweepDeg <= (w.home ? w.home.sweptDeg + 9 : W.sideSwap.doneSweepDeg[1]);
  return {
    ...w,
    job,
    moveOut: null,
    openOutLab: null,
    sideSwap: alreadyThere ? null : { side: targetSide },
    customStation: null,
  };
}

/**
 * Sets or updates an active 3D station target inside the fighting-wing cone (TS-252, TS-253):
 *  - Same-side click or live altitude adjustment: flies horizontally and vertically simultaneously onto (fwd, left, alt).
 *  - Opposite-side click: routes >= 500 ft behind Lead's six via sideSwap while simultaneously flying vertically toward alt.
 *  - holdInPlace (Debug placeWing): holds #2's exact placed 3D station in cruise trim until Lead manoeuvres.
 */
export function withFwStation(w, { fwd = -442, left = -442, alt = W.stackFt, side = null, holdInPlace = false } = {}) {
  if (!w) return w;
  const aftFt = Math.max(20, -Number(fwd ?? -442));
  const outFt = Math.max(20, Math.abs(Number(left ?? -442)));
  const heightFt = Number.isFinite(Number(alt)) ? Number(alt) : W.stackFt;
  const targetSide =
    side === 'left' || side === 1
      ? 1
      : side === 'right' || side === -1
        ? -1
        : Number(left) >= 0
          ? 1
          : -1;
  const horizFt = Math.hypot(aftFt, outFt);
  const slantFt = Math.hypot(horizFt, heightFt);
  const sweepDeg = horizFt > 1e-6 ? Math.atan2(aftFt, outFt) / DEG : W.sweptDeg;
  const curSide = w.lastSeen?.levelSide ?? w.job?.side ?? targetSide;
  const crossSides = !holdInPlace && curSide * targetSide < 0;
  const job = setFwJobSide(w.job, targetSide, Boolean(holdInPlace || !crossSides));
  return {
    ...w,
    job,
    picker: carryPickerForCommand(w.picker, null, { aborted: true }),
    moveOut: null,
    openOutLab: null,
    rejoin: null,
    rejoinCaptureReady: false,
    rejoinCaptureSide: null,
    sideSwap: crossSides ? { side: targetSide } : null,
    customStation: {
      active: true,
      aftFt,
      outFt,
      slantFt,
      sweepDeg,
      side: targetSide,
      heightFt,
      holdInPlace: Boolean(holdInPlace),
    },
  };
}

/** Clears any custom 3D cone station so #2 returns to standard fighting-wing home (625 ft / 45° / -50 ft, TS-253). */
export function clearFwStation(w) {
  if (!w || !w.customStation) return w;
  return { ...w, customStation: null };
}

/**
 * Updates an existing fighting-wing wingman state to fly a live 2-ship SARJ or TRJ/HTRJ (B4, Step 12.8; TS-239, TS-247, TS-263)
 * while preserving w.st, w.sight, and picker history/weights for bumpless hand-over (TS-257, TS-260).
 */
export function withFwRejoin(w, rejoin) {
  if (!w || !rejoin) return w;
  const side = rejoin.turnSide || rejoin.sTo || w.job?.side || -1;
  const rejoinTechId = rejoin.kind === 'sarj' ? 'sarj' : rejoin.kind === 'trj' ? 'trj' : null;
  const basePicker = carryPickerForCommand(w.picker, rejoinTechId);
  const cooldowns = { ...(basePicker.cooldowns ?? {}) };
  if (rejoin.kind === 'trj') delete cooldowns.htrj;
  return {
    ...w,
    job: setFwJobSide(w.job, side),
    picker: { ...basePicker, cooldowns },
    moveOut: null,
    openOutLab: null,
    labTurn: null,
    labRecover220: false,
    sideSwap: null,
    customStation: null,
    rejoin: { ...rejoin },
    rejoinCaptureReady: false,
    rejoinCaptureSide: null,
  };
}

/**
 * Starts a live FW -> LAB or Close -> LAB open-out move on the tactical wingman (Step 12.8, TS-263).
 * From Close (`fromClose: true`), runs T8 `moving-out` first and hands directly into `into-lab` at `retractSlantFt` (~365 ft).
 * From FW (`fromClose: false`), starts `into-lab` immediately on frame 1.
 */
export function withOpenOutLab(w, { targetSide, spacingFt, fromClose = false, fromKey = null, fromSide = null } = {}) {
  if (!w) return w;
  const side = targetSide === 1 || targetSide === -1
    ? targetSide
    : (w.lastSeen?.levelSide || w.job?.side || -1);
  const nextSpacing = Number.isFinite(Number(spacingFt)) && Number(spacingFt) > 0 ? Number(spacingFt) : 5000;
  const job = setFwJobSide(w.job, side);
  const moveOut = fromClose
    ? {
        fromKey: fromKey ?? null,
        fromSide: fromSide ?? w.lastSeen?.levelSide ?? side,
        side,
        intoLab: true,
      }
    : null;
  const basePicker = carryPickerForCommand(w.picker, 'into-lab');
  const cooldowns = { ...(basePicker.cooldowns ?? {}) };
  if (fromClose) delete cooldowns['moving-out'];
  return {
    ...w,
    stationMode: fromClose ? 'fw' : (w.stationMode ?? 'fw'),
    job,
    picker: { ...basePicker, cooldowns },
    openOutLab: { side, spacingFt: nextSpacing },
    moveOut,
    customStation: null,
    rejoin: null,
    rejoinCaptureReady: false,
    rejoinCaptureSide: null,
    labTurn: null,
    labRecover220: false,
    sideSwap: null,
  };
}

/**
 * Commands a live 2-ship LAB tactical turn (all 7 buttons; Step 12.8, TS-262) on the tactical wingman without
 * resetting w.st or w.sight. Starts the technique at full weight on the press while stepLead's 90°/s roll onset,
 * shaper 1-4 G/s onset, and engine 0.25 s spool keep motion C1 smooth.
 */
export function withLabTurn(w, turnCmd) {
  if (!w || !turnCmd) return w;
  const spacingFt =
    Number.isFinite(Number(turnCmd.spacingFt)) && Number(turnCmd.spacingFt) > 0
      ? Number(turnCmd.spacingFt)
      : (w.labSpacingFt ?? 5000);
  const basePicker = carryPickerForCommand(w.picker, 'lab-turn');
  const picker = {
    ...basePicker,
    srcId: null,
    lastRef: null,
    techRef: null,
    xferFrom: null,
    xfer: { path: 1, height: 1 },
    weight: { path: 1, height: 1 },
  };
  return {
    ...w,
    stationMode: 'lab',
    labSpacingFt: spacingFt,
    labTurn: { ...turnCmd, startedAtW: w.t },
    labFixTarget: turnCmd.fixTarget ? { fwd: turnCmd.fixTarget.fwd, left: turnCmd.fixTarget.left } : null,
    labRecover220: false,
    customStation: null,
    moveOut: null,
    openOutLab: null,
    sideSwap: null,
    rejoin: null,
    picker,
  };
}

/** Clears an active LAB turn and optionally updates labState ('abeam' | 'trail' | 'lead'; TS-262). */
export function clearLabTurn(w, nextLabState = null) {
  if (!w) return w;
  const labState =
    nextLabState === 'abeam' || nextLabState === 'trail' || nextLabState === 'lead'
      ? nextLabState
      : (w.labState ?? 'abeam');
  return {
    ...w,
    labTurn: null,
    labFixTarget: null,
    labState,
  };
}

/**
 * Sets or updates an active live 3D LAB click-box target (TS-253, TS-262): moves #2 simultaneously horizontally
 * and vertically to (fwd, left, alt) in Lead's level frame while preserving w.st, w.sight, and picker cooldowns.
 */
export function withLabStation(w, { fwd = 0, left = -5000, alt = 0, side = null, spacingFt = null } = {}) {
  if (!w) return w;
  const targetFwd = Number.isFinite(Number(fwd)) ? Number(fwd) : 0;
  const rawLeft = Number.isFinite(Number(left)) ? Number(left) : -(w.labSpacingFt ?? 5000);
  const targetAlt = Number.isFinite(Number(alt)) ? Number(alt) : 0;
  const targetSide =
    side === 'left' || side === 1
      ? 1
      : side === 'right' || side === -1
        ? -1
        : rawLeft >= 0
          ? 1
          : -1;
  const targetLeft = rawLeft === 0 ? targetSide * (w.labSpacingFt ?? 5000) : targetSide * Math.abs(rawLeft);
  const nextSpacing =
    Number.isFinite(Number(spacingFt)) && Number(spacingFt) > 0
      ? Number(spacingFt)
      : Math.max(500, Math.abs(targetLeft));
  const job = setFwJobSide(w.job, targetSide, true);
  return {
    ...w,
    stationMode: 'lab',
    labState: 'abeam',
    labSpacingFt: nextSpacing,
    labTurn: null,
    labRecover220: false,
    job,
    picker: carryPickerForCommand(w.picker, null, { aborted: true }),
    moveOut: null,
    openOutLab: null,
    rejoin: null,
    rejoinCaptureReady: false,
    rejoinCaptureSide: null,
    sideSwap: null,
    customStation: {
      active: true,
      isLab: true,
      fwd: targetFwd,
      left: targetLeft,
      alt: targetAlt,
      side: targetSide,
    },
  };
}

/** Clears any active custom LAB click-box station cleanly (TS-262). */
export function clearLabStation(w) {
  return clearFwStation(w);
}

/** Lead's wing line and path, level: { nose (his horizontal path, unit), left (level, unit) }; guarded near vertical pitch (TS-254). */
function coneFrame(v, fallbackNose = null) {
  const horizLen = Math.hypot(v.x, v.y);
  const nose = horizLen >= 5
    ? { x: v.x / horizLen, y: v.y / horizLen, z: 0 }
    : fallbackNose && Math.hypot(fallbackNose.x, fallbackNose.y) > 1e-6
      ? unit3({ x: fallbackNose.x, y: fallbackNose.y, z: 0 })
      : len3(v) > 1e-6
        ? unit3(v)
        : { x: 1, y: 0, z: 0 };
  const left = unit3(cross3(Z, nose));
  return { nose, left };
}

/**
 * The plane he steers in: C1-smooth blend from level Z into Lead's turn plane once Lead banks past 8-18° and turns faster
 * than 0.015-0.040 rad/s (Spec 7e §7.7, TS-254), eliminating the 1-frame 15° bank frame step while keeping wings-level climbs/descents level.
 * levelTurns: the line abreast turn buttons, whose turns are level (TS-262). He steers those in the level plane: Lead is about
 * 5,000 ft away, and as Lead rolled out, his tilting turn plane tipped the last of #2's turn downward and rolled #2 past 90°
 * (98° of bank at 0.8 G).
 */
function turnPlaneOf(seen, levelTurns = false) {
  const omRaw = seen.turn?.omega ?? { x: 0, y: 0, z: 0 };
  const omLen = len3(omRaw);
  const sBank = smoothstep((Math.abs(seen.leadBankDeg ?? 0) - 8) / 10);
  const sOm = smoothstep((Math.abs(omRaw.z ?? 0) - 0.015) / 0.025);
  const sPlane = omLen > 1e-6 ? sBank * sOm : 0;
  const omegaUp = omLen > 1e-6 ? scale3(omRaw, (Math.sign(dot3(omRaw, Z)) || 1) / omLen) : Z;
  const out = sPlane > 1e-6 && !levelTurns ? unit3(add3(scale3(Z, 1 - sPlane), scale3(omegaUp, sPlane))) : Z;
  const omegaL = scale3(omRaw, sPlane);
  const turning = sPlane >= 0.5;
  return { omegaL, turning, out, sPlane };
}

/** Lead now (S01, S02) from seeFw's one-delay dead-reckoning (B02, R1); { ownP, ownV } his own state now (S08), or as seen in picture mode. */
function leadNowOf(seen, st, picture = false) {
  if (picture) return { leadNow: seen.lead.p, leadV: seen.lead.v, ownP: seen.own.p, ownV: seen.own.v };
  return { leadNow: seen.lead.p, leadV: seen.lead.v, ownP: st.pm, ownV: st.vel };
}

/**
 * Curvilinear range in Lead's turn (S18, S19, S20; Spec 7e §7.5): s = R atan2(-x, R - y) the arc behind Lead round his
 * circle, d = R - sqrt((R - y)^2 + x^2) the offset inside it (+ toward centre), and closing from velocities. When Lead's
 * turn radius exceeds maxCircleRadiusFt (20,000 ft) or bank < turnFrameDeg, falls back smoothly to straight-line limits
 * (-x, y, dot(ownV - leadV, cone.nose)) in Lead's horizontal heading frame so climbs/descents do not couple stack height into range (S8a, D17, D21).
 */
function arcRange(seen, job, now, cone) {
  const { leadNow, leadV, ownP, ownV } = now;
  const nL = unit3(leadV);
  const R = seen.turn.radiusFt;
  const onCircle = Boolean(seen.turn.centre) && Number.isFinite(R) && R <= W.maxCircleRadiusFt && Math.abs(seen.leadBankDeg) >= W.turnFrameDeg;
  const inward = onCircle ? unit3(seen.turn.aPerp) : scale3(cone.left, job.dir || seen.levelSide || -1);
  const rel = sub3(ownP, leadNow);
  const x = dot3(rel, onCircle ? nL : cone.nose);
  const y = dot3(rel, inward);
  const linClosing = dot3(sub3(ownV, leadV), cone.nose);
  if (!onCircle) {
    return {
      onCircle: false,
      sContFt: -x,
      dContFt: y,
      arcFt: job.turning ? -x : null,
      dFt: job.turning ? y : null,
      closing: job.turning ? linClosing : seen.closure,
      linClosing,
    };
  }
  const r = Math.hypot(R - y, x);
  const radialIn = scale3(add3(scale3(inward, y - R), scale3(nL, x)), 1 / Math.max(r, 1));
  const axis = unit3(cross3(nL, inward));
  const tangent = unit3(cross3(axis, radialIn));
  const sContFt = R * Math.atan2(-x, R - y);
  const dContFt = R - r;
  const cirClosing = (R * dot3(ownV, tangent)) / Math.max(r, 1) - len3(leadV);
  return {
    onCircle: true,
    sContFt,
    dContFt,
    arcFt: job.turning ? sContFt : null,
    dFt: job.turning ? dContFt : null,
    closing: job.turning ? cirClosing : seen.closure,
    linClosing,
  };
}

/**
 * B09 Steering Loop (Spec 7e §7.7; the review D2; writes S31 ω_cmd):
 *  - ω_cmd = ω_FF + K_χ * (χ_w - χ), with K_χ = 0.5 /s (W.kChiPerSec), scaled smoothly by (1 - wingsLevelShare).
 */
function steerFromRef(w, ref, chiOwnDeg, V, u, plane) {
  const chiErrDeg = wrapDeg(ref.chiWantedDeg - chiOwnDeg); // S30
  const omegaP = W.kChiPerSec * (chiErrDeg * DEG);
  const omegaFf = ref.omegaFfRadps;
  const wlShare = clamp01(ref.wingsLevelShare ?? (ref.holdWingsLevel ? 1 : 0));
  let omegaCmd = (omegaFf + omegaP) * (1 - wlShare); // S31 (rad/s, + turning left in plane)
  const techPathW = clamp(ref.weight?.path ?? 0, 0, 1);
  if (wlShare >= 1 - 1e-6) {
    omegaCmd = 0;
  } else if (ref.maxTurnG != null) {
    const maxOm = (ref.maxTurnG * G_FTPS2) / Math.max(V, 100);
    omegaCmd = clamp(omegaCmd, -maxOm, maxOm);
  } else if (ref.pathKind === 'line' && Math.abs(omegaFf) < 1e-4) {
    const alignShare = smoothstep((Math.abs(chiErrDeg) - 12) / 38);
    const baseCapG = W.levelTurnG + techPathW * (W.lineTechTurnG - W.levelTurnG);
    const capG = Math.max(baseCapG, W.levelTurnG + alignShare * (2.25 - W.levelTurnG));
    const maxLevelOm = (capG * G_FTPS2) / Math.max(V, 100);
    omegaCmd = clamp(omegaCmd, -maxLevelOm, maxLevelOm);
  }
  const side = unit3(cross3(plane.out, u));
  const aTurn0 = scale3(side, omegaCmd * V);
  const terms = {
    chiErrDeg,
    angleDeg: Math.abs(chiErrDeg),
    pG: (Math.abs(omegaP) * V) / G_FTPS2,
    ffG: (omegaFf * Math.sign(omegaP || omegaFf || 1) * V) / G_FTPS2,
    aimTurnDps: Math.abs(omegaFf) / DEG,
    aimTurnRawDps: Math.abs(omegaCmd) / DEG,
    aimJumpFt: 0,
  };
  return { omegaCmd, aTurn0, terms };
}

/**
 * B10 Vertical Loop (Spec 7e §7.7; the review D1; TS-250, TS-254, TS-262; writes S32 ΔG_v):
 *  - Evaluates true Earth-vertical altitude error and climb rate (un-attenuated by cos(leadBank)).
 *  - Calm station-keeping, away turns, and close/rejoin transitions bound downward demand at -vertMinDownG (-0.45 G -> +0.55 G upright).
 *  - Urgent turn-in pull-behinds and high-to-cone reversals open smooth overbank downward slice (~98-130° overbank + positive seat G),
 *    while tight climbing escapes (climbEscapeShare > 0) open upward climb authority with a 44-56° pitch taper (|flat(u)| >= 0.55).
 *  - Planned upright zoom climbs (climbAuthority > 0, e.g. LAB crossing turns, TS-262) open errClamp toward 450 ft and maxVertG
 *    toward 3.2 G while staying strictly upright (distinct from overbankShare and climbEscapeShare).
 */
function verticalFromRef(w, ref, now, st, u, _out, seen = null, job = null, pullBehindActive = false) {
  const dz = w.probe ? ref.heightTargetFt + probeAt(w, 'heightTarget') : ref.heightTargetFt;
  const hRateTarget = ref.heightRateTargetFtps ?? 0;
  const errFt = now.leadNow.z + dz - st.pm.z;
  const hDot = st.vel.z - now.leadV.z;
  const errRate = hRateTarget - hDot;
  const uprightOnly =
    ref.pitchOwner === 'sarj' ||
    ref.pitchOwner === 'trj' ||
    ref.pitchOwner === 'htrj' ||
    ref.pitchOwner === 'intoLab' ||
    ref.pitchOwner === 'overshoot' ||
    ref.pitchOwner === 'movingOut' ||
    ref.pitchOwner === 'station';
  const climbShare = uprightOnly ? 0 : clamp01(ref.climbEscapeShare ?? 0);
  const climbAuth = clamp01(ref.climbAuthority ?? 0);
  const reverseSliceOk =
    !uprightOnly &&
    climbShare < 0.1 &&
    climbAuth < 0.1 &&
    Boolean(job?.into && job?.turning) &&
    ref.aimKind === 'passClear' &&
    (seen?.heightFt ?? 0) > 85;
  const overbankShare =
    !uprightOnly &&
    climbShare < 0.1 &&
    climbAuth < 0.1 &&
    Boolean(job?.into && job?.turning) &&
    (Boolean(pullBehindActive) || reverseSliceOk) &&
    (ref.pitchOwner === 'passClear' || ref.pitchOwner === 'lagAbeam' || ref.pitchOwner === 'behind39' || reverseSliceOk)
      ? smoothstep(((ref.urgency ?? 0) - 0.5) / 0.25) * smoothstep((-errFt - 12) / 28)
      : 0;
  const baseErrClamp = Math.max(
    W.vertErrClampFt + overbankShare * ((W.vertTacticalErrClampFt ?? 300) - W.vertErrClampFt),
    climbShare * 550,
  );
  const errClamp = baseErrClamp;
  const effErrFt = clamp(errFt, -errClamp, errClamp);
  const climbRateGain = climbAuth > 1e-6 ? W.vertGPerFtps + climbAuth * (0.06 - W.vertGPerFtps) : W.vertGPerFtps;
  const rateGain = errRate < 0
    ? Math.max(climbRateGain, W.vertGPerFtps + overbankShare * ((W.vertDownGPerFtps ?? W.vertGPerFtps) - W.vertGPerFtps))
    : climbRateGain;
  const rawVertG = W.vertGPerFt * effErrFt + rateGain * errRate;
  let minVertG = -W.vertMinDownG;
  if (overbankShare > 0) {
    const hNow = seen?.heightFt ?? -errFt;
    const fadeDepthFt = W.vertDownFadeDepthFt ?? 220;
    const fadeSpanFt = Math.max(W.vertDownFadeSpanFt ?? 90, 1);
    const fadeRateFtps = reverseSliceOk ? 135 : (W.vertDownFadeRateFtps ?? 75);
    const fadeRateSpanFt = Math.max(W.vertDownFadeRateSpanFt ?? 60, 1);
    const uDepth = clamp01((hNow + fadeDepthFt + fadeSpanFt) / fadeSpanFt);
    const uSink = clamp01((hDot + fadeRateFtps + fadeRateSpanFt) / fadeRateSpanFt);
    const downFade = overbankShare * (uDepth * uDepth * (3 - 2 * uDepth)) * (uSink * uSink * (3 - 2 * uSink));
    minVertG = -(W.vertMinDownG + downFade * ((W.vertMaxDownG ?? 1.95) - W.vertMinDownG));
  }
  const baseMaxVertG = W.vertMaxG + climbShare * (4.2 - W.vertMaxG);
  const maxVertG = climbAuth > 1e-6
    ? Math.max(baseMaxVertG, W.vertMaxG + climbAuth * (2.4 - W.vertMaxG))
    : baseMaxVertG;
  const vertG = clamp(rawVertG, minVertG, maxVertG); // S32
  const aV = scale3(Z, vertG * G_FTPS2);
  const hold1G = perp3(Z, u);
  let vertVec = scale3(perp3(aV, u), 1 / G_FTPS2);
  if (climbShare > 0 && vertG > 0) {
    const pitchDegNow = Math.asin(clamp(u.z, -1, 1)) / DEG;
    const pitchTaper = 1 - smoothstep((pitchDegNow - 44) / 12);
    vertVec = scale3(vertVec, pitchTaper);
  }
  const hold = add3(hold1G, vertVec);
  const terms = {
    errRate,
    pG: W.vertGPerFt * effErrFt,
    dG: rateGain * errRate,
    vertG,
    limit: rawVertG > maxVertG || rawVertG < minVertG,
  };
  return { dz, errFt, hDot, aV, hold, hold1G, vertVec, vertG, climbEscapeShare: climbShare, terms };
}

/** Largest share s in [0, 1] of trim with |fixed + s * trim| <= limG. */
function scaleToCap(fixed, trim, limG) {
  if (len3(add3(fixed, trim)) <= limG + 1e-9) return { vec: trim, s: 1 };
  if (len3(fixed) >= limG) return { vec: { x: 0, y: 0, z: 0 }, s: 0 };
  const a = dot3(trim, trim);
  const b = 2 * dot3(fixed, trim);
  const c = dot3(fixed, fixed) - limG * limG;
  const s = a > 1e-12 ? Math.max(0, Math.min(1, (-b + Math.sqrt(Math.max(0, b * b - 4 * a * c))) / (2 * a))) : 0;
  return { vec: scale3(trim, s), s };
}

/**
 * Unload-roll-pull along aircraft-relative bodyUp (TS-250): holds minG (+0.5 G positive seat G) while wings are more than
 * pullStartDeg (62°) off the wanted lift plane so #2 rolls cleanly onto the pull vector, then ramps smoothly to 100% by
 * pullWithinDeg (20°). Preserves unit3(lift) so gAndBankForLift always sees the true target bank (including overbank > 90°).
 */
function unloadRollPull(lift, bodyUp, rules = W) {
  const len = len3(lift);
  if (len <= 1e-9) return lift;
  const cosAng = clamp(dot3(lift, bodyUp) / len, -1, 1);
  const angDeg = Math.acos(cosAng) / DEG;
  const inDeg = rules.pullWithinDeg ?? 20;
  const startDeg = Math.max(inDeg + 1, rules.pullStartDeg ?? 62);
  if (angDeg <= inDeg) return len < rules.minG ? scale3(unit3(lift), rules.minG) : lift;
  const uPull = clamp01((startDeg - angDeg) / (startDeg - inDeg));
  const s = uPull * uPull * (3 - 2 * uPull);
  const gOut = Math.max(rules.minG, rules.minG + s * Math.max(0, len - rules.minG));
  return scale3(unit3(lift), gOut);
}

/**
 * Lift composer (B13, R6, D17, D20, S42, S43, S44; Spec 7e §7.8; TS-250): composes 3D lift vector (G) from 1 G hold,
 * vertical demand, and horizontal turn (aTurn, ft/s²), trimming over a 0.2 G soft knee (W.capKneeG, softMin).
 *  - Bounds downward overbank hold relative to horizontal turn (-hold_up <= vertOverbankMaxRatio * (|turn| - vertOverbankTurnMinG))
 *    so tight pull-behinds slice at ~98-120° overbank while light horizontal turns stay upright (>= +0.55 G) instead of flipping 178° inverted.
 *  - When climbing or arresting a descent (vertG > 0) while turn exceeds gLim, protects at least 1 G hold plus dive-arrest
 *    upward acceleration (up to 62% of gLim) so #2 pulls cleanly out of overbank descents while still turning hard.
 */
export function liftWithin(aTurn, hold, cap, bodyUp, vert = null, applyUrp = true, uprightReversalFloor = false) {
  const turn = scale3(aTurn, 1 / G_FTPS2);
  const hold1G = vert?.hold1G ?? hold;
  const vertG = vert?.vertG ?? 0;
  const climbEscapeShare = clamp01(vert?.climbEscapeShare ?? 0);
  let holdBounded = hold;

  if (len3(hold1G) > 1e-6) {
    const lvlUp = unit3(hold1G);
    const turnMag = len3(turn);
    const curUp = dot3(holdBounded, lvlUp);
    const uprightFloorG = Math.max(W.minG, 1 - W.vertMinDownG);
    const turnMinG = W.vertOverbankTurnMinG ?? 1.25;
    const maxRatio = W.vertOverbankMaxRatio ?? 0.48;
    const baseMinUp =
      turnMag <= turnMinG
        ? uprightFloorG * (1 - turnMag / Math.max(turnMinG, 1e-6))
        : -maxRatio * (turnMag - turnMinG);
    // Low-altitude reversal onto Lead's circle stays upright (>= +0.25 G, estimate) so stepLead rolls over the top instead of inverted (TS-250, Ruling 5).
    const minUpAllowed = uprightReversalFloor ? Math.max(baseMinUp, 0.25) : baseMinUp;
    if ((vertG < -W.vertMinDownG || curUp < minUpAllowed) && curUp < minUpAllowed) {
      holdBounded = add3(holdBounded, scale3(lvlUp, minUpAllowed - curUp));
    }
  }

  let lift = add3(holdBounded, turn);
  const turnMagSq = dot3(turn, turn);
  if (turnMagSq < W.minG * W.minG && vertG > -(1 + W.minG) && len3(hold1G) > 1e-6) {
    const lvlUp = unit3(hold1G);
    const minUp = Math.sqrt(Math.max(0, W.minG * W.minG - turnMagSq));
    const curUp = dot3(lift, lvlUp);
    if (curUp < minUp) lift = add3(lift, scale3(lvlUp, minUp - curUp));
  }

  const rawG = len3(lift);
  let capGaveWay = 'none';
  const gLim = rawG > cap - W.capKneeG ? softMin(rawG, cap, W.capKneeG) : rawG;
  if (rawG > cap - W.capKneeG && rawG > gLim + 1e-9) {
    const vertVec = vert?.vertVec ?? { x: 0, y: 0, z: 0 };
    const fixed1 = add3(hold1G, turn);
    if (vertG > 0 && len3(vertVec) > 1e-9 && len3(fixed1) <= gLim + 1e-9) {
      lift = add3(fixed1, scaleToCap(fixed1, vertVec, gLim).vec);
      capGaveWay = 'climb';
    } else if (vertG > 0 && len3(vertVec) > 1e-9) {
      const sinkShare = clamp01((-(vert?.hDot ?? 0) - 10) / 45);
      const errShare = clamp01(((vert?.errFt ?? 0) - 80) / 220);
      const climbKeepShare = Math.max(0.25, sinkShare, 0.7 * errShare, 0.92 * climbEscapeShare);
      let holdKeep = add3(hold1G, scale3(vertVec, climbKeepShare));
      const maxHoldKeep = Math.max(len3(hold1G), (0.62 + 0.24 * climbEscapeShare) * gLim);
      if (len3(holdKeep) > maxHoldKeep) holdKeep = scale3(unit3(holdKeep), maxHoldKeep);
      if (len3(holdKeep) < gLim) {
        lift = add3(holdKeep, scaleToCap(holdKeep, turn, gLim).vec);
      } else {
        lift = scale3(unit3(holdKeep), gLim);
      }
      capGaveWay = 'turn';
    } else if (vertG < -W.vertMinDownG || dot3(hold, hold1G) <= 0) {
      lift = len3(lift) > 1e-9 ? scale3(unit3(lift), gLim) : { x: 0, y: 0, z: 0 };
      capGaveWay = 'turn';
    } else {
      const holdRem = vertG > 0 ? hold1G : hold;
      const belowShare = clamp01(((vert?.errFt ?? 0) - W.holdFloorBelowFt) / W.holdFloorSpanFt);
      const minHoldShare = W.holdFloorShare + W.holdFloorTopUp * belowShare;
      const holdFloor = scale3(holdRem, minHoldShare);
      const holdFlex = scale3(holdRem, 1 - minHoldShare);
      const fixedTurnPlusFloor = add3(turn, holdFloor);
      if (len3(fixedTurnPlusFloor) <= gLim + 1e-9) {
        lift = add3(fixedTurnPlusFloor, scaleToCap(fixedTurnPlusFloor, holdFlex, gLim).vec);
        capGaveWay = 'hold';
      } else if (len3(holdFloor) < gLim) {
        lift = add3(holdFloor, scaleToCap(holdFloor, turn, gLim).vec);
        capGaveWay = 'turn';
      } else {
        lift = len3(turn) > 1e-9 ? scale3(unit3(turn), gLim) : { x: 0, y: 0, z: 0 };
        capGaveWay = 'turn';
      }
    }
  }
  if (len3(lift) < W.minG) {
    const fallbackDir = len3(lift) > 1e-9 ? unit3(lift) : len3(hold1G) > 1e-9 ? unit3(hold1G) : Z;
    lift = scale3(fallbackDir, W.minG);
  }
  const commandedG = Math.max(W.minG, len3(lift)); // S44 commanded G before unload-roll-pull and shaper
  if (applyUrp) lift = unloadRollPull(lift, bodyUp, W);
  return { lift, commandedG, capGaveWay, rawG, gLim };
}

/**
 * B11 Energy, Physics Feed-Forward & Proportional Speed Law (S4; Spec 7e §7.8; TS-241, TS-250, TS-254, Step 12.4; writes S33, S34):
 *  - Continuous speed-offset band (`rejoinWeight`), continuous MAX-power weight (`fullPowerWeight`), continuous torque floor
 *    (`continuousTorqueFloorPct`: 20% in FW, 20% -> 6% during rejoins, -> 0% on overshootBreak), and optional `maxTorquePct` cap.
 *  - One unified speed-brake arbiter (`stepBrakeArbiter`, Ruling 1: power first, speed brake when power alone >= 6% TQ cannot reach
 *    walking pace by stop buffer, preserving non-rejoin FW `b5-*` and `moving-out` timing bit-for-bit).
 *  - Gates rollInLeadThr strictly to away turns (!job?.into), clamps negative leadAccelKtps when stretched in an away turn,
 *    uses unloaded actual G for drag feed-forward when bleeding/neutral, and blends ref.torquePct continuously by torqueWeight.
 */
function powerFromRef(w, seen, st, guard, ref, commandedG, actualG, leadKias, job = null, cone = null, rejoin = null, aeroOpts = null) {
  const BI = W.brakes;
  const rejoinW = clamp01(ref.rejoinWeight ?? (ref.rejoinSpeed ? 1 : 0));
  const loKt = -W.powerBandKias + rejoinW * (W.rejoinBandKias[0] + W.powerBandKias);
  const hiKt = W.powerBandKias + rejoinW * (W.rejoinBandKias[1] - W.powerBandKias);
  const dKt = clamp(ref.speedOffsetKt, loKt, hiKt); // S27g
  const baseWantKias = leadKias + dKt;
  const targetKiasW = ref.targetKias != null ? clamp01(ref.targetKiasWeight ?? 1) : 0;
  const wantKias0 = targetKiasW > 1e-6
    ? (targetKiasW >= 1 - 1e-9 ? ref.targetKias : baseWantKias + targetKiasW * (ref.targetKias - baseWantKias))
    : baseWantKias;
  const wantKias = w.probe ? wantKias0 + probeAt(w, 'wantKias') : wantKias0;
  const speedErrKt = wantKias - st.kias;
  const pKtps = W.speedKvPerSec * speedErrKt;
  const pFtps = speedErrKt * KT_TO_FTPS;

  // Continuous fullPowerWeight & energy intent from reference only (Step 12.7, TS-261: guard never authors bleed intent)
  const fullPowerW = clamp01(ref.fullPowerWeight ?? (ref.fullPower ? 1 : 0));
  const fullPowerHard = fullPowerW >= 0.99;
  const idleAllowedW = clamp01(ref.idleAllowedWeight ?? 0);
  const baseIntent = clamp(ref.energyIntent ?? 0, -1, 1);
  const effectiveIntent = baseIntent + fullPowerW * (1 - baseIntent);

  // Shared energy model capacities & rejoin deceleration demand at conservative g = 1 (Step 12.4, Rulings 1-3)
  const kias = Math.max(st.kias, 1);
  const altFt = st.pm.z + (aeroOpts?.densityAltOffsetFt ?? 0);
  const config = aeroOpts?.config ?? null;
  const cleanConfig = !config || config === 'clean';
  const cap = brakingCapacities(kias, altFt, 1, config);
  const stopBufFt = rejoinStopBufferFt(rejoin);
  const aNeed = rejoinW > 1e-6
    ? neededDecelFtps2(seen.slant, stopBufFt, rejoinClosureFtps(seen), walkingPaceFtps(), W.energy.brakeReactSec)
    : 0;

  // Unified speed-brake arbiter S34 (Step 12.4, Ruling 1 + D8/D25/TS-241/TS-250 non-rejoin FW parity + TS-263 wideTurnInWeight gating)
  const wideTurnInW = clamp01(ref.wideTurnInWeight ?? 0);
  const wideRatio = rejoinW > 1e-6 ? clamp01(wideTurnInW / rejoinW) : wideTurnInW;
  const wideQuietW = wideRatio * smoothstep((seen.slant - 800) / 400);
  const rejoinEnergyNeed = rejoinW > 1e-6 ? (1 - wideQuietW) * (aNeed / Math.max(cap.floor6DecelFtps2, 0.5)) : 0;
  const forceOff =
    !cleanConfig ||
    (fullPowerW >= 0.5 && !(idleAllowedW > 1e-6)) ||
    (effectiveIntent >= 0.25 && rejoinEnergyNeed < 1) ||
    (Boolean(w.brakeArbiter?.on) && seen.closure < 0 && effectiveIntent >= 0);
  const forceOn = !forceOff && Boolean(ref.brakeForceOn);
  const techNeed = Math.max(0, ref.brakeNeed ?? 0);
  const minBoardsKias = job?.turning && job?.into
    ? leadKias + (W.miss?.hotBleedOverKt ?? 8)
    : leadKias - BI.slowKt;
  const fastEnough = st.kias >= minBoardsKias;
  const closingForeAft = !cone || !seen.lead?.v || dot3(sub3(st.vel, seen.lead.v), cone.nose) > 5;
  const powerCappedClosing = (guard.powerCapShare ?? 0) >= 0.7 && seen.closure > BI.boardsFtps;
  const fwTriggerCond =
    fastEnough &&
    (Boolean(job?.turning) || closingForeAft || seen.slant < 540) &&
    seen.closure > BI.boardsFtps &&
    (effectiveIntent <= BI.bleedOnIntent || powerCappedClosing);
  const fwRetractCond =
    seen.closure < BI.boardsOffFtps ||
    (effectiveIntent > BI.bleedOffIntent && (guard.powerCapShare ?? 0) < 0.35) ||
    !fastEnough;
  const fwNeed = fwTriggerCond ? 1.1 : fwRetractCond ? 0 : 0.8;
  const useArbiterTiming = rejoinW > 1e-6 || techNeed > 0 || forceOn;
  const brakeNeed = useArbiterTiming ? Math.max(rejoinEnergyNeed, techNeed) : fwNeed;
  const brakeArbiter = stepBrakeArbiter(
    w.brakeArbiter,
    {
      need: brakeNeed,
      override: forceOff ? 'forceOff' : forceOn ? 'forceOn' : 'none',
      onDwellSec: useArbiterTiming ? BI.arbiterOnSec : BI.boardsOnSec,
      minHoldSec: useArbiterTiming ? BI.arbiterHoldSec : BI.boardsHoldSec,
      minOffSec: useArbiterTiming ? BI.arbiterOffSec : 0,
      cleanConfig,
    },
    STEP_SEC,
    BI,
  );
  const boards = brakeArbiter.on;

  // Physics feed-forwards (S44 drag of G + climb rate S27c + speed-brake drag when boards are out)
  const thrMax = Math.max(thrustPerWeight(kias, altFt), 1e-6);
  const leadClimbFtps = seen.lead?.v?.z ?? 0;
  const ownClimbFtps = st.vel.z;
  const plannedClimbFtps = leadClimbFtps + (ref.heightRateTargetFtps ?? 0);
  const climbFfFtps = W.climbFfOwnShare * ownClimbFtps + W.climbFfPlannedShare * plannedClimbFtps;
  const effLeadAccelKtps =
    !job?.into && seen.slant > W.turnPowerStretchStartFt
      ? Math.max(0, seen.leadAccelKtps ?? 0)
      : (seen.leadAccelKtps ?? 0);
  const effDragG = effectiveIntent <= 0 ? Math.min(commandedG, actualG) : commandedG;
  const ffThrottle = throttleFor(effLeadAccelKtps, kias, altFt, effDragG, climbFfFtps, boards ? 'boards' : null, config);
  const cmdGDragFrac = ffThrottle; // S44

  // Roll-in power lead strictly for AWAY turns (!intoRolling, TS-254): turning into #2 never adds roll-in power lead
  const rollDpsAbs = Math.abs(seen.leadRollDps ?? 0);
  const rollingIn = (seen.leadBankDeg ?? 0) * (seen.leadRollDps ?? 0) > 0;
  const intoRolling = Boolean(job?.into) || ((seen.leadRollDps ?? 0) * (seen.levelSide || -1) > 2);
  const rollLeadShare = !intoRolling && rollingIn
    ? clamp01((rollDpsAbs - W.rollInLeadMinDps) / Math.max(W.rollInLeadFullDps - W.rollInLeadMinDps, 1))
    : 0;
  const gEndExpected = 1 / Math.max(0.25, Math.cos(clamp(seen.leadBankDeg ?? 0, -FW_SEE.bankCarryMaxDeg, FW_SEE.bankCarryMaxDeg) * DEG));
  const extraRollGDrag = Math.max(0, dragPerWeight(kias, altFt, Math.max(effDragG, gEndExpected)) - dragPerWeight(kias, altFt, effDragG));
  const rollInLeadThr = rollLeadShare * (extraRollGDrag / thrMax);

  // Proportional speed loop (Kv = 0.3 /s, D21, D23) + energy intent bias converted to throttle authority
  const ktasRatio = iasToTasKt(kias, altFt) / kias;
  const speedLoopThr = ((pKtps * ktasRatio * KT_TO_FTPS) / G_FTPS2) / thrMax;
  const biasKtps = effectiveIntent * W.intentBiasKtps;
  const biasThr = ((biasKtps * ktasRatio * KT_TO_FTPS) / G_FTPS2) / thrMax;

  // Continuous throttle saturation, continuous torque floor (20% FW, 20 -> 6% rejoin, -> 0% overshootBreak), and smooth fullPowerW
  const rawThrottle = ffThrottle + rollInLeadThr + speedLoopThr + biasThr;
  const floorPct = continuousTorqueFloorPct(aNeed * (1 - wideQuietW), cap, rejoinW, idleAllowedW);
  const floorThr = floorPct <= 1e-6 ? 0 : throttleAtTorque(floorPct, kias, altFt);
  const baseThr = clamp01(Math.max(rawThrottle, floorThr));
  let throttle = baseThr;
  if (ref.torquePct != null) {
    const tqW = clamp01(ref.torqueWeight ?? 1);
    const tqThr = clamp01(throttleAtTorque(ref.torquePct, kias, altFt));
    throttle = clamp01((1 - tqW) * baseThr + tqW * tqThr);
  }
  if (fullPowerHard) {
    throttle = 1;
  } else if (fullPowerW > 0) {
    throttle = Math.max(throttle, fullPowerW);
  }
  if (ref.maxTorquePct != null) {
    throttle = Math.min(throttle, clamp01(throttleAtTorque(ref.maxTorquePct, kias, altFt)));
  }
  // Single power-clipping point (Step 12.7, the review §D, TS-261): requests <= guard.maxThrottle pass untouched.
  const preGuardThr = throttle;
  if (guard.maxThrottle != null && guard.maxThrottle < 1 - 1e-6) {
    throttle = Math.min(throttle, guard.maxThrottle);
  }
  const clippedThrottle = Math.max(0, preGuardThr - throttle);

  const idle = idleAllowedW >= 0.5 && (w.idle ? throttle < W.idleBand : throttle <= 1e-6);
  const maxPower =
    !(ref.maxTorquePct != null && ref.maxTorquePct < 99) &&
    !(guard.maxThrottle != null && guard.maxThrottle < 1 - 1e-3) &&
    (fullPowerHard || (w.maxPower ? throttle > 1 - W.idleBand : throttle >= 1 - 1e-6));

  const terms = {
    kind: idle ? 'idle' : maxPower ? 'max' : 'hold',
    pFtps,
    iFtps: 0,
    bandClip: ref.speedOffsetKt <= loKt + 1e-6 || ref.speedOffsetKt >= hiKt - 1e-6,
    ffThr: ffThrottle,
    leadThr: rollInLeadThr,
    speedThr: speedLoopThr,
    biasThr,
    cmdGDragFrac,
  };

  return {
    ask: { throttle: idle ? 0 : throttle, ...(boards ? { boards: true } : {}) },
    throttle: idle ? 0 : throttle,
    clippedThrottle,
    idle,
    maxPower,
    boards,
    brakeArbiter,
    wantKias,
    cmdGDragFrac,
    terms,
  };
}

/** Job label for the trace: active technique or guard filter when active, else B03 phase/case or side-swap label. */
function jobLabel(guard, picker, job, sideSwap, stationMode = 'fw', labState = 'abeam', labStation = false) {
  if (guard.filterOn) return 'guard-filter';
  if (picker.activeId) return picker.activeId;
  if (stationMode === 'lab') return labStation ? 'lab-station' : `lab-${labState}`;
  if (job.turning) return `turn-${job.entry ? `${job.entry.into ? 'into' : 'away'}-${job.entry.range}` : 'on'}`;
  if (sideSwap) return 'side-swap';
  return 'swept';
}

/**
 * One 20 Hz step of the fighting wing wingman. refSt: the aircraft he flies off, at the same moment as his own state.
 * Returns { w, trace }.
 */
export function stepFwWingman(w, refSt, opts = null) {
  const dOff = opts?.densityAltOffsetFt ?? w.st.densityAltOffsetFt ?? 0;
  const { mem, seen } = seeFw(w.sight, seenOf(refSt), seenOf(w.st));
  const st = w.st;
  const stC = w.picture ? { ...st, pm: { ...st.pm, x: seen.own.p.x, y: seen.own.p.y, z: seen.own.p.z }, vel: seen.own.v } : st;
  const V = Math.max(len3(stC.vel), 1);
  const u = scale3(stC.vel, 1 / V);
  const plane = turnPlaneOf(seen, w.stationMode === 'lab' && Boolean(w.labTurn));
  const leadKias = seen.leadKias;
  const now = leadNowOf(seen, st, Boolean(w.picture));
  const cone = coneFrame(seen.lead.v, w.lastConeNose);

  // Step B03 (Phase & Case, S21, S22) with last step's capture errors and locked target side (moveOut / sideSwap / customStation / rejoin)
  const pilotBias = w.pilotBias?.active ? stepPilotBias(w.pilotBias, STEP_SEC, seen.slant) : (w.pilotBias ?? null);
  const probeActive = Boolean(w.probe && probeAt(w, w.probe.at) !== 0);
  const prevChiErr = Math.abs(wrapDeg((w.lastChiWantedDeg ?? 0) - (w.lastChiOwnDeg ?? 0)));
  const preCustomSide = w.customStation?.active ? w.customStation.side : null;
  const lockedSide =
    w.moveOut?.side ??
    w.openOutLab?.side ??
    w.sideSwap?.side ??
    (w.rejoin ? (w.rejoin.turnSide || w.rejoin.sTo || null) : preCustomSide);
  let job = probeActive ? w.job : fwJob(w.job, seen, { shortKt: leadKias - st.kias, chiErrAbs: prevChiErr, lockedSide });
  const activeCustomStation = w.customStation?.active && !job.turning && !w.rejoin && !w.moveOut && !w.openOutLab ? w.customStation : null;
  const wForRef =
    activeCustomStation === w.customStation && pilotBias === w.pilotBias
      ? w
      : { ...w, customStation: activeCustomStation, pilotBias };

  // Curvilinear range (S18-S20) and station generator dispatch (B07 + B05; TS-262):
  // 'fw' -> stations/trail-cone.js; 'lab' -> stations/line-abreast.js.
  const stationMode = w.stationMode === 'lab' ? 'lab' : 'fw';
  const arc = arcRange(seen, job, now, cone);
  const stationOut =
    stationMode === 'lab'
      ? lineAbreastStation({ w: wForRef, seen, job, st: stC, V, u, plane, now, cone, arc, probeAt })
      : trailConeStation({ w: wForRef, seen, job, st: stC, V, u, plane, now, cone, arc, probeAt });
  const { arcLoop, normalRef, chiOwnDeg, eTrackFt, dropLowFt, lowCounted, tauSec } = stationOut;

  // Step B04 Technique Picker & B06 Active Technique (registered in techniques/index.js; writes S23, S24, S26)
  const relCone = sub3(now.ownP, now.leadNow);
  const behindFt = -dot3(relCone, cone.nose);
  const crossFt = dot3(relCone, cone.left);
  const seenForTech = { ...seen, behindFt, crossFt, ownKias: stC.kias, ownBankDeg: -(stC.bank ?? 0), planeOut: plane.out };
  const pickerCtx = {
    seen: seenForTech,
    guard: w.guard,
    phase: job,
    arc: { ...arc, cActual: arcLoop.cActual },
    normalRef,
    V,
    chiOwnDeg,
    stationMode,
    labState: w.labState ?? 'abeam',
    labSpacingFt: w.labSpacingFt ?? 5000,
    labTurn: w.labTurn ?? null,
    pilotBias,
    moveOut: w.moveOut,
    openOutLab: w.openOutLab ?? null,
    sideSwap: w.sideSwap,
    customStation: activeCustomStation,
    rejoin: w.rejoin,
    rejoinRunSec: w.picker?.runSec ?? 0,
    wideTurnInWeight: w.lastWideTurnInWeight ?? 0,
    activeTechId: w.picker?.activeId ?? null,
    activeTechStage: w.picker?.state?.stage ?? null,
    densityAltOffsetFt: dOff,
    ownG: stC.g ?? 1,
    config: opts?.config ?? null,
  };
  const picker = probeActive ? startFwPicker() : stepFwPicker(w.picker, pickerCtx, STEP_SEC);
  let nextPicker = picker;
  const moveOut = w.moveOut && !picker.finishedMoveOut && picker.activeId === 'moving-out' ? w.moveOut : null;
  const htrjFinished = Boolean(w.rejoin?.fromLab && w.picker?.activeId === 'htrj' && !picker.activeId);
  const rejoinCaptureReady = Boolean(w.rejoin && !htrjFinished && picker.rejoinCaptureReady);
  const rejoinCaptureSide = htrjFinished ? null : (picker.rejoinCaptureSide ?? null);
  let rejoin;
  if (htrjFinished) {
    // Bumpless htrj -> trj hand-off (TS-263): clear fromLab, carry current KIAS into trj goalKt, and bypass 1.5 s xferFrom lag.
    rejoin = { ...w.rejoin, fromLab: false, carryGoalKt: stC.kias };
    const nextCooldowns = { ...(picker.cooldowns ?? {}) };
    delete nextCooldowns.trj;
    nextPicker = {
      ...picker,
      cooldowns: nextCooldowns,
      srcId: null,
      xferFrom: null,
      xfer: { path: 1, height: 1 },
      weight: { path: 1, height: 1 },
    };
  } else {
    rejoin = w.rejoin && !picker.finishedRejoin && !rejoinCaptureReady ? w.rejoin : null;
  }

  let nextStationMode = stationMode;
  let labSpacingFt = w.labSpacingFt ?? 5000;
  // LAB -> Fighting wing rejoin completion (SMM 16.20 para 66, TS-263): switch cleanly into trail-cone FW mode.
  if (w.rejoin && !rejoin && !rejoinCaptureReady && w.rejoin.to === 'fw' && stationMode === 'lab') {
    nextStationMode = 'fw';
    const postSide = w.rejoin.turnSide || w.rejoin.sTo || seen.levelSide || job.side || -1;
    job = setFwJobSide(job, postSide, true);
  }

  // LAB turn completion handshake & post-turn 220 KIAS recovery latch (TS-204, TS-262)
  const labTurnFinished = Boolean(stationMode === 'lab' && w.labTurn && picker.activeId !== 'lab-turn');
  const labTurn = labTurnFinished ? null : (w.labTurn ?? null);
  let labState = w.labState ?? 'abeam';
  let labRecover220 = Boolean(w.labRecover220);
  if (labTurnFinished) {
    labState = Math.abs(crossFt) >= Math.abs(behindFt) ? 'abeam' : (behindFt > 0 ? 'trail' : 'lead');
    labRecover220 = stC.kias < KIAS_LAB - 1.5;
    if (labState === 'abeam') {
      const postSide = Math.sign(crossFt) || job.side || -1;
      job = setFwJobSide(job, postSide, true);
    }
  } else if (stationMode === 'lab' && !labTurn && labRecover220) {
    const leadSteadyNow = !job.turning && Math.abs(seen.leadBankDeg ?? 0) < 5;
    if (
      stC.kias >= KIAS_LAB - 1.5 ||
      (leadSteadyNow && ((seen.leadAccelKtps ?? 0) < -0.15 || seen.leadKias > KIAS_LAB + 2))
    ) {
      labRecover220 = false;
    }
  }

  // Live FW/Close -> LAB open-out completion handshake (TS-263)
  const openOutLabFinished = Boolean(
    w.openOutLab && !moveOut && w.picker?.activeId === 'into-lab' && picker.activeId !== 'into-lab',
  );
  const openOutLab = openOutLabFinished ? null : (w.openOutLab ?? null);
  if (openOutLabFinished) {
    nextStationMode = 'lab';
    labState = 'abeam';
    labSpacingFt = w.openOutLab.spacingFt ?? labSpacingFt;
    labRecover220 = stC.kias < KIAS_LAB - 1.5;
    const postSide = w.openOutLab.side === 1 ? 1 : -1;
    job = setFwJobSide(job, postSide, true);
  }

  const SS = W.sideSwap;
  const swapOutFt = activeCustomStation ? activeCustomStation.outFt : (w.home ?? W).sweptFt * Math.cos((w.home ?? W).sweptDeg * DEG);
  const swapSlantBounds = activeCustomStation
    ? [Math.max(450, activeCustomStation.slantFt - 65), activeCustomStation.slantFt + 65]
    : SS.doneSlantFt;
  const swapSweepBounds = activeCustomStation
    ? [Math.max(15, activeCustomStation.sweepDeg - 9), Math.min(80, activeCustomStation.sweepDeg + 9)]
    : w.home ? [w.home.sweptDeg - 9, w.home.sweptDeg + 9] : SS.doneSweepDeg;
  const sideSwapDone =
    Boolean(w.sideSwap) &&
    (job.turning ||
      (seen.levelSide === w.sideSwap.side &&
        Math.abs(w.sideSwap.side * swapOutFt - crossFt) <= SS.doneLatFt &&
        seen.slant >= swapSlantBounds[0] &&
        seen.slant <= swapSlantBounds[1] &&
        seen.sweepDeg >= swapSweepBounds[0] &&
        seen.sweepDeg <= swapSweepBounds[1] &&
        Math.abs(chiOwnDeg) <= SS.doneChiDeg &&
        Math.abs(stC.bank ?? 0) <= SS.doneBankDeg));
  const sideSwap = w.sideSwap && !sideSwapDone ? w.sideSwap : null;

  // Step B08 Scalar Reference Blender (S25 + S26 -> S27a-S27g)
  const ref = blendFwReferences(normalRef, picker.techRef, picker.weight, probeActive ? 0 : (w.guard?.urgency ?? 0));

  // Step B09 Steering Loop (S31 ω_cmd) and B10 Vertical Loop (S32 ΔG_v with profile rate ḣ_T)
  const steer = steerFromRef(wForRef, ref, chiOwnDeg, V, u, plane);
  const pullBehindActive =
    (picker.activeId === 'pass-clear' && picker.state?.stage === 'pullBehind') ||
    (picker.activeId === 'lag-abeam' && picker.state?.stage === 'lag') ||
    picker.activeId === 'behind-39';
  const vert0 = verticalFromRef(wForRef, ref, now, stC, u, plane.out, seen, job, pullBehindActive);

  // Step B12 Limits-Only Separation Guard (Step 12.7, the review §D, TS-247 Ruling 4, TS-261, Ruling 9 TS-264):
  // continuous bubbleWeight (zeroed under Ruling 9 training-error exemption while always-on 33.4 ft collision barrier holds).
  const sit = { seen, st: stC, job, turning: plane.turning, out: plane.out, u, V, ownP: now.ownP, ownV: now.ownV, leadNow: now.leadNow, leadV: now.leadV };
  const evasiveWeight = clamp01(
    Math.max(ref.evasiveWeight ?? 0, clamp01(ref.fullPowerWeight ?? 0) * clamp01((vert0.climbEscapeShare ?? 0) * 5)),
  );
  const biasExemptW = pilotBias?.active ? clamp01(pilotBias.bubbleExemptWeight ?? 1) : 0;
  const guardEnv = {
    bubbleWeight: (1 - biasExemptW) * (1 - clamp01(ref.closePassWeight ?? ref.rejoinWeight ?? 0)),
    rejoinWeight: clamp01(ref.rejoinWeight ?? 0),
    wideTurnInWeight: clamp01(ref.wideTurnInWeight ?? 0),
    idleAllowedWeight: clamp01(ref.idleAllowedWeight ?? 0),
    stopBufferFt: rejoinStopBufferFt(w.rejoin),
    config: opts?.config ?? null,
    densityAltOffsetFt: dOff,
    evasiveWeight,
  };
  const guardRaw = stepFwGuard(
    w.guard,
    sit,
    {
      omegaCmd: steer.omegaCmd,
      vertGCmd: vert0.vertG,
      vertErrFt: vert0.errFt,
      vertHDot: vert0.hDot,
      hold1G: vert0.hold1G,
      dz: vert0.dz,
      climbEscapeShare: vert0.climbEscapeShare ?? 0,
    },
    guardEnv,
  );
  const guardBounds = probeActive
    ? {
        ...guardRaw,
        on: false,
        urgency: 0,
        powerCapShare: 0,
        bleedReq: 0,
        maxThrottle: 1,
        capOpenG: 0,
        cap: guardRaw.capNormal,
        omegaBounds: [-Infinity, Infinity],
        vertGBounds: [-Infinity, Infinity],
      }
    : guardRaw;

  // Single lift-clipping point in B13 (Step 12.7, the review §D, TS-261): requests inside guard bounds pass untouched.
  const [omLo, omHi] = guardBounds.omegaBounds;
  const wantDOm = clamp(steer.omegaCmd, omLo, omHi) - steer.omegaCmd;
  const prevDOm = probeActive ? 0 : (w.guard?.dOmBounded ?? 0);
  const maxDOmStep = (wantDOm !== 0 ? W.guard.slewOnRadps2 : W.guard.slewOffRadps2) * STEP_SEC;
  const dOmBounded = probeActive ? 0 : prevDOm + clamp(wantDOm - prevDOm, -maxDOmStep, maxDOmStep);
  const omegaBounded = steer.omegaCmd + dOmBounded;
  const filterOn = Math.abs(dOmBounded) > 1e-3;
  const sideVecClip = unit3(cross3(plane.out, u));
  const aTurnClipped = filterOn ? scale3(sideVecClip, omegaBounded * V) : steer.aTurn0;

  const [vgLo, vgHi] = guardBounds.vertGBounds;
  const vertGBounded = clamp(vert0.vertG, vgLo, vgHi);
  const clippedVertG = vertGBounded - vert0.vertG;
  let holdClipped = vert0.hold;
  let vertClipped = vert0;
  if (Math.abs(clippedVertG) > 1e-6) {
    const aV = scale3(Z, vertGBounded * G_FTPS2);
    let vertVec = scale3(perp3(aV, u), 1 / G_FTPS2);
    if ((vert0.climbEscapeShare ?? 0) > 0 && vertGBounded > 0) {
      const pitchDegNow = Math.asin(clamp(u.z, -1, 1)) / DEG;
      vertVec = scale3(vertVec, 1 - smoothstep((pitchDegNow - 44) / 12));
    }
    holdClipped = add3(vert0.hold1G, vertVec);
    vertClipped = { ...vert0, aV, hold: holdClipped, vertVec, vertG: vertGBounded };
  }

  const filterExtraFrac = filterOn ? clamp01(Math.abs(dOmBounded) / W.guard.filterFullRadps) : 0;
  const effCapOpenG = Math.max(
    guardBounds.capOpenG,
    filterExtraFrac * ((guardBounds.capMax ?? guardBounds.capNormal) - guardBounds.capNormal),
  );
  const guardCap = guardBounds.capNormal + effCapOpenG;

  // Merge guard urgency (S36) and smooth cap opening (S40) into B13 (liftWithin), unload-roll-pull, and post-URP B14 (shapeFwLift, TS-254)
  const urgency = clamp01(Math.max(ref.urgency, guardBounds.urgency));
  const tacMaxG = Math.min(W.tacticalMaxG ?? 6, stallLimitG(st.kias));
  // In the four each wingman follows one who is himself manoeuvring, so the pull grows down the line (5.2 G for #3 and 5.5 to 6 G for
  // #4 in a 60° turn into #3): held to the moves' 4.5 G target (TS-205), which kept the ranges as good or better, unless he is really close.
  const fourMaxG = w.home ? W.four.maxG + smoothstep((W.four.freeFromFt - seen.slant) / W.four.freeSpanFt) * (tacMaxG - W.four.maxG) : Infinity;
  const capG = Math.min(Math.max(guardBounds.capNormal, guardCap + ref.capChangeG), Math.max(guardBounds.capNormal, tacMaxG), fourMaxG);
  const reversingLow =
    (picker.activeId === 'lag-abeam' || picker.activeId === 'pass-clear') &&
    picker.state?.stage === 'reverse' &&
    (seen.heightFt ?? 0) <= 0;
  const composed = liftWithin(aTurnClipped, holdClipped, capG, st.bodyUp, vertClipped, false, reversingLow);
  if (w.home) {
    // Down the four the height bobble grows too (#4 rolled to 116° at 1 G as Lead rolled out): outside the bubble he eases down
    // with his lift still up instead of rolling past 90°; inside it he does whatever gets him clear.
    const floorUpG = W.four.upG * smoothstep((seen.slant - W.four.upFromFt) / W.four.freeSpanFt);
    if (composed.lift.z < floorUpG) composed.lift = add3(composed.lift, scale3(Z, floorUpG - composed.lift.z));
  }
  const urpLift = unloadRollPull(composed.lift, st.bodyUp, W);
  const shaped = shapeFwLift(w.shapedG ?? st.g, urpLift, urgency, STEP_SEC, W);
  const lift = shaped.lift;

  // Step B11 Power Law (S44 G drag + S27c climb + away-only roll-in lead + 0.3 /s speed loop + guard.maxThrottle clip -> S33, S34)
  const pw = powerFromRef(
    wForRef,
    seen,
    stC,
    guardBounds,
    ref,
    composed.commandedG,
    len3(lift),
    leadKias,
    job,
    cone,
    w.rejoin,
    { config: opts?.config ?? null, densityAltOffsetFt: dOff },
  );
  const clipped = {
    turnRadps: dOmBounded,
    vertG: clippedVertG,
    throttle: pw.clippedThrottle ?? 0,
    any: filterOn || Math.abs(clippedVertG) > 1e-3 || (pw.clippedThrottle ?? 0) > 1e-3,
  };
  const capOpenUsed = effCapOpenG > 1e-3 && composed.rawG > guardBounds.capNormal + 1e-3;
  const guard = {
    ...guardBounds,
    on: Boolean(clipped.any || capOpenUsed),
    bleedReq: (pw.clippedThrottle ?? 0) > 1e-3 ? guardBounds.powerCapShare : 0,
    capOpenG: effCapOpenG,
    cap: guardCap,
    omegaBounded,
    vertGBounded,
    dOmBounded,
    aTurn: aTurnClipped,
    hold: holdClipped,
    vert: vertClipped,
    filterOn,
    filterEngaged: Boolean(clipped.any || guardBounds.on),
    omPick: filterOn ? omegaBounded / DEG : null,
    clipped,
  };

  const ask = pw.ask;
  const ho = w.handOver && w.handOver.t < w.handOver.sec ? w.handOver : null;
  let appliedLift = lift;
  let appliedThrottle = ask.throttle;
  let nextHandOver = null;
  if (ho) {
    const tHoNext = ho.t + STEP_SEC;
    const uHo = clamp01(tHoNext / Math.max(ho.sec, 1e-6));
    const alphaHo = uHo * uHo * (3 - 2 * uHo);
    if (ho.lift0) appliedLift = add3(scale3(ho.lift0, 1 - alphaHo), scale3(lift, alphaHo));
    if (ho.throttle0 != null) appliedThrottle = ho.throttle0 * (1 - alphaHo) + ask.throttle * alphaHo;
    nextHandOver = tHoNext >= ho.sec - 1e-9 ? null : { ...ho, t: tHoNext };
  }
  const cmdGDrag = {
    lift: appliedLift,
    g: len3(appliedLift),
    commandedG: composed.commandedG,
    dragThrustFrac: pw.cmdGDragFrac,
    wantKias: pw.wantKias,
    throttle: appliedThrottle,
    idle: pw.idle,
    boards: pw.boards,
  };
  const wantAtt = gAndBankForLift(composed.lift, st.nose, st.pm.up, st.bank * DEG);
  const bankErrAbs = Math.abs(wrapDeg(wantAtt.bankRad / DEG - st.bank));
  const closeOrRejoin = Boolean((ref.closePassWeight ?? 0) > 0.5 || w.rejoin || w.moveOut || w.sideSwap);
  const rollShare = closeOrRejoin ? 0 : clamp01(Math.max(urgency, (bankErrAbs - 40) / 45));
  const rollMaxDps = ref.rollMaxDps != null
    ? ref.rollMaxDps
    : W.rollDps + rollShare * ((W.rollMaxDps ?? 180) - W.rollDps);
  const rollOpts = ref.rollAccelDps2 != null
    ? { ...ROLL, maxRateDps: rollMaxDps, maxAccelDps2: ref.rollAccelDps2 }
    : { ...ROLL, maxRateDps: rollMaxDps };
  const rollOnsetOpt = ref.rollOnsetSec != null
    ? (ref.rollOnsetSec > 0 ? { rollOnsetSec: ref.rollOnsetSec } : {})
    : (closeOrRejoin ? {} : { rollOnsetSec: W.picker.rollOnsetSec ?? 0.12 });
  const next = stepLead(st, {
    lift: appliedLift,
    roll: rollOpts,
    ...rollOnsetOpt,
    gOnset: shaped.onsetGps,
    uprightReversal: true,
    ...(capG > shakerG(st.kias) ? { maxG: capG } : {}),
    ...(opts?.config ? { config: opts.config } : {}),
    ...(dOff ? { densityAltOffsetFt: dOff } : {}),
    ...ask,
    throttle: appliedThrottle,
  });

  const gAsk = len3(composed.lift);
  const { arcFt, dFt } = arc;
  const jobName = jobLabel(guard, picker, job, sideSwap, stationMode, labState, Boolean(activeCustomStation?.isLab));
  const pitch = ref.pitchOwner;
  const side = unit3(cross3(plane.out, u));
  const r3 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);
  const liftDir = len3(composed.lift) > 1e-9 ? unit3(composed.lift) : null;

  const ctl = {
    steerAngleDeg: r3(steer.terms.angleDeg),
    steerPG: r3(steer.terms.pG),
    steerFfG: r3(steer.terms.ffG),
    aimTurnDps: r3(steer.terms.aimTurnDps),
    aimTurnRawDps: r3(steer.terms.aimTurnRawDps),
    aimJumpFt: r3(steer.terms.aimJumpFt),
    turnAskG: r3(dot3(steer.aTurn0, side) / G_FTPS2),
    turnFlownG: r3(dot3(guard.aTurn, side) / G_FTPS2),
    turnGrantedG: r3(dot3(composed.lift, side)),
    turnWinner: guard.filterOn ? 'filter' : 'steer',
    capG: r3(capG),
    capBind: composed.capGaveWay !== 'none',
    capGaveWay: composed.capGaveWay,
    urgency: r3(urgency),
    onsetGps: r3(shaped.onsetGps),
    urp: Boolean(liftDir) && dot3(liftDir, st.bodyUp) < Math.cos(W.pullWithinDeg * DEG) - 1e-9,
    arcDssFt: r3(arcLoop.terms.dssFt),
    arcFfFt: r3(arcLoop.terms.ffFt),
    arcKcFt: r3(arcLoop.terms.kcFt),
    arcWantFt: r3(arcLoop.terms.wantFt),
    arcLimit: arcLoop.terms.limit,
    vertErrFt: r3(vert0.errFt),
    vertRateFtps: r3(vert0.terms.errRate),
    vertPG: r3(vert0.terms.pG),
    vertDG: r3(vert0.terms.dG),
    vertG: r3(guard.vertGBounded),
    vertLimit: vert0.terms.limit,
    powerKind: pw.terms.kind,
    powerPFtps: r3(pw.terms.pFtps),
    powerIFtps: r3(pw.terms.iFtps),
    powerBandClip: pw.terms.bandClip,
    guardOn: guard.on,
    filterOn: guard.filterOn,
    filterEngaged: guard.filterEngaged,
    leadG: r3(seen.leadG),
    phase: job.phase,
    caseLabel: job.caseLabel,
    techActive: picker.activeId,
    techWeightPath: r3(picker.weight.path),
    techWeightHeight: r3(picker.weight.height),
  };

  return {
    w: {
      ...w,
      st: next,
      sight: mem,
      guard,
      job,
      picker: nextPicker,
      stationMode: nextStationMode,
      labTurn,
      labState,
      labSpacingFt,
      labRecover220,
      pilotBias,
      moveOut,
      openOutLab,
      rejoin,
      rejoinCaptureReady,
      rejoinCaptureSide,
      sideSwap,
      customStation: activeCustomStation,
      lastConeNose: cone.nose,
      lastLabRel: { fwdFt: -behindFt, leftFt: crossFt },
      t: w.t + STEP_SEC,
      offFt: arcLoop.offFt,
      dropLowFt,
      pursuitTauSec: tauSec, // B05's slewed pursuit spot (s of Lead's travel, + lead), null out of a turn
      brakeArbiter: pw.brakeArbiter,
      idle: pw.idle,
      maxPower: pw.maxPower,
      boards: pw.boards,
      shapedG: ho ? len3(appliedLift) : shaped.shapedG,
      handOver: nextHandOver,
      lastOutput: {
        lift: appliedLift,
        throttle: appliedThrottle,
        boards: pw.boards,
        g: len3(appliedLift),
      },
      activeRef: ref,
      lastWideTurnInWeight: clamp01(ref.wideTurnInWeight ?? 0),
      lastJobName: jobName,
      lastChiOwnDeg: chiOwnDeg,
      lastChiWantedDeg: ref.chiWantedDeg,
      lastArcErrAbs: Math.max(Math.abs(arcLoop.eRange), eTrackFt),
      preProbeERange: probeActive ? w.preProbeERange : arcLoop.eRange,
      preProbeSpeedOffsetKt: probeActive ? w.preProbeSpeedOffsetKt : arcLoop.speedOffsetKt,
      lastSeen: seen,
      cmdGDrag,
    },
    trace: {
      t: w.t + STEP_SEC,
      job: jobName,
      aim: ref.aimKind,
      offFt: Math.round(arcLoop.offFt),
      predFt: Math.round(guard.predFt),
      slant: seen.slant,
      closure: seen.closure,
      losDps: seen.losDps,
      aspectDeg: seen.aspectDeg,
      hcaDeg: seen.hcaDeg,
      heightTargetFt: Math.round(vert0.dz),
      wantKias: pw.wantKias,
      gAsk,
      overEstimate: guard.on && gAsk > guard.capNormal + 1e-6,
      cWantFtps: guard.on ? null : arcLoop.cWant,
      cActualFtps: arcLoop.cActual,
      low: lowCounted,
      sFt: arcFt == null ? null : Math.round(arcFt),
      dFt: dFt == null ? null : Math.round(dFt),
      pitchOwner: pitch,
      lineShort: guard.lineShort,
      passFt: guard.passFt == null ? null : Math.round(guard.passFt),
      omNomDps: guard.omNom,
      omPickDps: guard.omPick,
      brakes: pw.boards ? (pw.idle ? 'IDLE + BOARDS' : 'BOARDS') : pw.idle ? 'IDLE' : null,
      capGaveWay: composed.capGaveWay,
      cmdGDrag,
      ctl,
    },
  };
}

/**
 * Whether #2 has settled inside the fighting-wing 500-1,000 ft, 30-60° cone near -50 ft stack (or active customStation, TS-241, TS-244, TS-253).
 * When targetSide (+1 left, -1 right) is supplied, also requires #2 to be on that side of Lead.
 */
export function settledInFwCone(w, targetSide = null) {
  const s = w?.lastSeen;
  if (!s || w.picker?.activeId || w.moveOut || w.openOutLab || w.rejoin || w.sideSwap || w.boards) return false;
  if (targetSide != null && s.levelSide !== targetSide) return false;
  const M = W.movingOut;
  const cs = w.customStation?.active ? w.customStation : null;
  if (cs) {
    return (
      Math.abs(s.slant - cs.slantFt) <= 60 &&
      Math.abs(s.sweepDeg - cs.sweepDeg) <= 8 &&
      Math.abs(s.heightFt - cs.heightFt) <= 45 &&
      Math.abs(s.closure) <= M.settledClosureFtps &&
      Math.abs(w.st.bank ?? 0) <= M.settledBankDeg &&
      Math.abs(w.st.kias - s.leadKias) <= M.settledKt
    );
  }
  const pb = w.pilotBias?.active ? w.pilotBias : null;
  if (pb && pb.mode !== 'fix') {
    return Math.abs(w.st.bank ?? 0) <= M.settledBankDeg;
  }
  const tools = pb?.tools;
  const checkHoriz = !pb || (tools?.lateral !== false && tools?.speed !== false);
  const checkVert = !pb || tools?.vertical !== false;
  const checkSpd = !pb || tools?.speed !== false;
  const spdDiffKt = pb
    ? Math.abs(iasToTasKt(w.st.kias, w.st.pm?.z ?? 6000) - iasToTasKt(s.leadKias, s.lead?.p?.z ?? (w.st.pm?.z ?? 6000)))
    : Math.abs(w.st.kias - s.leadKias);
  if (w.home) { // the four's own places (four-live.js): #2 sits at 60°, on the edge of the pair's band
    return (
      Math.abs(s.slant - w.home.sweptFt) <= 60 &&
      Math.abs(s.sweepDeg - w.home.sweptDeg) <= 8 &&
      Math.abs(s.heightFt - w.home.stackFt) <= M.settledHeightFt &&
      Math.abs(s.closure) <= M.settledClosureFtps &&
      Math.abs(w.st.kias - s.leadKias) <= M.settledKt &&
      Math.abs(w.st.bank ?? 0) <= M.settledBankDeg
    );
  }
  return (
    (!checkHoriz || (s.slant >= M.settledSlantFt[0] && s.slant <= M.settledSlantFt[1] && s.sweepDeg >= M.settledSweepDeg[0] && s.sweepDeg <= M.settledSweepDeg[1])) &&
    (!checkVert || Math.abs(s.heightFt - W.stackFt) <= M.settledHeightFt) &&
    (!checkSpd || (Math.abs(s.closure) <= M.settledClosureFtps && spdDiffKt <= M.settledKt)) &&
    Math.abs(w.st.bank ?? 0) <= M.settledBankDeg
  );
}

/** Whether #2 has completed his active LAB tactical turn and rolled wings near level (<= 6° bank; TS-262; plus ticked Fix-tool axes in Smart-ON error mode, TS-264). */
export function settledInLab(w) {
  if (!w || w.labTurn || w.picker?.activeId === 'lab-turn' || Math.abs(w.st?.bank ?? 0) > 6) return false;
  const pb = w.pilotBias?.active && w.pilotBias.mode === 'fix' ? w.pilotBias : null;
  if (!pb || !w.lastSeen || !w.lastLabRel) return true;
  const B = W.bias;
  const tools = pb.tools ?? {};
  const { fwdFt, leftFt } = w.lastLabRel;
  const spacingFt = w.labSpacingFt ?? 5000;
  const s = w.lastSeen;
  let latOk = true;
  let fwdOk = true;
  if (w.labFixTarget) {
    if (tools.lateral !== false) latOk = Math.abs(leftFt - w.labFixTarget.left) <= B.settleTolFt;
    if (tools.speed !== false) fwdOk = Math.abs(fwdFt - w.labFixTarget.fwd) <= B.settleTolFt;
  } else if (w.labState === 'trail' || w.labState === 'lead') {
    const wantFwd = w.labState === 'lead' ? spacingFt : -spacingFt;
    if (tools.lateral !== false) latOk = Math.abs(leftFt) <= B.settleTolFt;
    if (tools.speed !== false) fwdOk = Math.abs(fwdFt - wantFwd) <= B.settleTolFt;
  } else {
    if (tools.lateral !== false) latOk = Math.abs(Math.abs(leftFt) - spacingFt) <= B.settleTolFt;
    if (tools.speed !== false) fwdOk = Math.abs(fwdFt) <= B.settleTolFt;
  }
  const vertOk = tools.vertical === false || Math.abs(s.heightFt) <= B.settleVertFt;
  const ownTasKt = iasToTasKt(w.st?.kias ?? KIAS_LAB, w.st?.pm?.z ?? 6000);
  const leadTasKt = iasToTasKt(s.leadKias ?? KIAS_LAB, s.lead?.p?.z ?? (w.st?.pm?.z ?? 6000));
  const spdOk = tools.speed === false || Math.abs(ownTasKt - leadTasKt) <= B.settleSpeedKt;
  return latOk && fwdOk && vertOk && spdOk;
}

/** Whether #2 has completed his live FW/Close -> LAB open-out move and settled near 220 KIAS and wings level in LAB mode (TS-263). */
export function settledOpenOutLab(w) {
  return Boolean(
    w &&
    !w.openOutLab &&
    !w.moveOut &&
    w.stationMode === 'lab' &&
    w.picker?.activeId !== 'into-lab' &&
    Math.abs(w.st?.bank ?? 0) <= 6 &&
    Math.abs((w.st?.kias ?? KIAS_LAB) - KIAS_LAB) <= 8,
  );
}

