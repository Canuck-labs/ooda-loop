// Deterministic 2D / 3D / Cockpit replay bridge for the Traffic Hot-Spot Analysis Workspace (PR B, Rev 3).
// Reuses `buildScenarioSetup`, `MC_STUDY_WINDS`, `MC_ERROR_PROFILES`, `magneticToTrue`, `setFieldTemperature`,
// `placeStraightInDescent`, `placeAstraPoints`, and `placeHarvardPoints` with zero duplicate flight math.

import {
  buildScenarioSetup,
  MC_DEFAULTS,
  MC_STUDY_WINDS,
  MC_ERROR_PROFILES,
  normalizeFormationShare,
  SYNTHETIC_ACTOR_IDS,
} from './monte-carlo.js';
import { magneticToTrue, trueToMagnetic } from './airfield.js';
import { setFieldTemperature, placeStraightInDescent, STANDARD_FIELD_TEMP_C } from './weather.js';
import { placeAstraPoints } from './astra-design.js';
import { placeHarvardPoints } from './harvard-design.js';
import { PILOT_PROFILES, PILOT_PARAM_VERSION, isPilotProfileActive } from './pilot-profiles.js';
import {
  FORBIDDEN_KEY_SET,
  TOWER_OFF_TRACKS,
  normalizePflMode,
  normalizeTempTag,
  normalizeArrivalWaves,
  normalizeOptionalPolicy,
  extractSnapshotMetaFields,
  applyPolicySetupFields,
  REPLAY_STUDY_DELETE_KEYS,
} from './hotspot-schema.js';

const HAS_OWN = Object.prototype.hasOwnProperty;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finiteOr = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const snapStepSec = (sec) => Math.max(0, Math.round(sec * 20) / 20);
const wrapMag = (deg) => {
  const m = ((Math.round(deg) % 360) + 360) % 360;
  return m === 0 ? 360 : m;
};

/**
 * Root-cause deterministic replay window defaults (the owner's ruling). Starts at least 60 s before CPA (and >= 20 s before the encounter first opened, capped at
 * 120 s before CPA) so the full climb-out / turn / breakout / spacing setup is visible, while exposing a 1-click
 * `CPA -15s` jump bookmark.
 */
export const REPLAY_WINDOW_DEFAULTS = Object.freeze({
  rootLeadMinSec: 60,     // min lead before CPA to show climb-out / turn / spacing root cause (est.)
  rootTriggerPadSec: 20,  // min padding before initial encounter trigger (est.)
  rootLeadMaxSec: 120,    // max lead before CPA so long breakout chains stay focused (est.)
  triggerOnlyLeadSec: 30, // lead before trigger-only Tower decisions with no CPA (est.)
  cpaQuickLeadSec: 15,    // quick-jump CPA bookmark (15 s prior to CPA)
  postCpaTailSec: 30,     // keep recording 10 s Monte Carlo turnover spawns 30 s past CPA
});

/**
 * Computes `{ tTriggerSec, tCpaSec, stopAtSec, cpaJumpSec, recordUntilSec }` for an encounter or replay example.
 * When `opts.leadSec` (or numeric `opts`) is explicitly given, honors that exact lead before trigger for callers
 * requesting a fixed window; otherwise uses the root-cause window (`REPLAY_WINDOW_DEFAULTS`).
 */
export function computeReplayWindow(ev, opts = {}) {
  const rawTrigger = ev?.tTriggerSec ?? ev?.t ?? ev?.trigger?.t;
  if (typeof rawTrigger !== 'number' || !Number.isFinite(rawTrigger) || rawTrigger < 0) {
    throw new Error('Cannot replay encounter: missing or invalid trigger time.');
  }
  const tTriggerSec = rawTrigger;
  const rawCpa = ev?.tCpaSec ?? ev?.cpaT ?? ev?.cpa?.t;
  const tCpaSec = (typeof rawCpa === 'number' && Number.isFinite(rawCpa) && rawCpa >= 0) ? rawCpa : null;
  const rawLead = typeof opts === 'number' ? opts : opts?.leadSec;

  let stopAtSec;
  if (Number.isFinite(rawLead) && rawLead >= 0) {
    stopAtSec = snapStepSec(tTriggerSec - rawLead);
  } else if (tCpaSec !== null) {
    const desired = Math.min(
      tTriggerSec - REPLAY_WINDOW_DEFAULTS.rootTriggerPadSec,
      tCpaSec - REPLAY_WINDOW_DEFAULTS.rootLeadMinSec,
    );
    stopAtSec = snapStepSec(Math.max(tCpaSec - REPLAY_WINDOW_DEFAULTS.rootLeadMaxSec, desired));
  } else {
    stopAtSec = snapStepSec(tTriggerSec - REPLAY_WINDOW_DEFAULTS.triggerOnlyLeadSec);
  }

  const cpaAnchor = tCpaSec !== null ? tCpaSec : tTriggerSec;
  const quickLead = tCpaSec !== null ? REPLAY_WINDOW_DEFAULTS.cpaQuickLeadSec : 10;
  const cpaJumpSec = Math.max(stopAtSec, snapStepSec(cpaAnchor - quickLead));
  const recordUntilSec = Math.max(stopAtSec + 10, snapStepSec(cpaAnchor + REPLAY_WINDOW_DEFAULTS.postCpaTailSec));

  return { tTriggerSec, tCpaSec, stopAtSec, cpaJumpSec, recordUntilSec };
}

/**
 * Canonical deterministic key matching an encounter or Top-N replay example to its pre-baked entry in
 * `dataset.replaySnapshots` (`${scenarioId}|${idA}|${idB}|${tStep}|${cpaStep}`).
 */
export function replaySnapshotKey(ev, scenarioFallback = null) {
  if (!isPlainObject(ev)) return null;
  const scFromEv = isPlainObject(ev.scenario) ? ev.scenario : null;
  const scFb = isPlainObject(scenarioFallback) ? scenarioFallback : null;
  const scenarioId = (typeof ev.scenarioId === 'string' && ev.scenarioId.trim())
    ? ev.scenarioId.trim()
    : (typeof scFromEv?.scenarioId === 'string' && scFromEv.scenarioId.trim())
      ? scFromEv.scenarioId.trim()
      : (typeof scFb?.scenarioId === 'string' && scFb.scenarioId.trim())
        ? scFb.scenarioId.trim()
        : '';
  const idA = typeof ev.idA === 'string' ? ev.idA.trim() : '';
  const idB = typeof ev.idB === 'string' ? ev.idB.trim() : '';
  const rawT = ev.tTriggerSec ?? ev.t ?? ev.trigger?.t;
  if (!scenarioId || !idA || typeof rawT !== 'number' || !Number.isFinite(rawT)) return null;
  const rawCpa = ev.tCpaSec ?? ev.cpaT ?? ev.cpa?.t;
  const cpaVal = (typeof rawCpa === 'number' && Number.isFinite(rawCpa)) ? rawCpa : rawT;
  return `${scenarioId}|${idA}|${idB}|${Math.round(rawT * 20)}|${Math.round(cpaVal * 20)}`;
}

/** Converts a live `sim.snapshot()` into a JSON-safe plain tree (Float64Array trails -> Array, full float fidelity). */
export function serializeSnapshotForJson(snap) {
  if (!snap || !Array.isArray(snap.aircraft)) return null;
  return {
    t: snap.t,
    steps: snap.steps,
    dice: snap.dice,
    aircraft: snap.aircraft.map((a) => ({
      ...a,
      ...(a.formPhys ? { formPhys: structuredClone(a.formPhys) } : {}),
      trail: a.trail && typeof a.trail.length === 'number' ? Array.from(a.trail) : [],
    })),
    stacked: snap.stacked,
    tally: snap.tally,
    ...(snap.radioState ? { radioState: structuredClone(snap.radioState) } : {}),
    ...(snap.pilotStatsState ? { pilotStatsState: structuredClone(snap.pilotStatsState) } : {}),
    ...(snap.pflStatsState ? { pflStatsState: structuredClone(snap.pflStatsState) } : {}),
    ...(snap.groundStatsState ? { groundStatsState: structuredClone(snap.groundStatsState) } : {}),
    ...(snap.formationStatsState ? { formationStatsState: structuredClone(snap.formationStatsState) } : {}),
    ...extractSnapshotMetaFields(snap),
  };
}

function hasForbiddenTreeKey(value, depth = 0) {
  if (depth > 16 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasForbiddenTreeKey(value[i], depth + 1)) return true;
    }
    return false;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (FORBIDDEN_KEY_SET.has(k)) return true;
    if (hasForbiddenTreeKey(value[k], depth + 1)) return true;
  }
  return false;
}

const MAX_REPLAY_COMMS_LOG = 80;
const MAX_TOWER_PAIR_LAST_T = 256;
const MAX_REPLAY_RADIO_QUEUE = 32;

function sanitizeRadioState(rawRadioState) {
  if (!isPlainObject(rawRadioState)) return null;
  const r = rawRadioState.radio;
  const tpl = rawRadioState.towerPairLastT;
  const log = rawRadioState.commsLog;
  if (!isPlainObject(r) || !isPlainObject(tpl) || !Array.isArray(log)) return null;
  if (
    !Number.isFinite(r.busyUntilT)
    || !Number.isFinite(r.busySec)
    || !Number.isFinite(r.callCount)
    || !Number.isFinite(r.steppedOnCount)
    || !Number.isFinite(r.towerLastT)
  ) {
    return null;
  }
  const radio = {
    busyUntilT: r.busyUntilT,
    txId: typeof r.txId === 'string' ? r.txId.slice(0, 32) : null,
    txRole: typeof r.txRole === 'string' ? r.txRole.slice(0, 16) : null,
    txText: typeof r.txText === 'string' ? r.txText.slice(0, 160) : null,
    busySec: Math.max(0, r.busySec),
    callCount: Math.max(0, Math.round(r.callCount)),
    steppedOnCount: Math.max(0, Math.round(r.steppedOnCount)),
    towerLastT: r.towerLastT,
    ...(Number.isFinite(r.nextTxT) ? { nextTxT: r.nextTxT } : {}),
    ...(Number.isFinite(r.closedExtends) ? { closedExtends: Math.max(0, Math.round(r.closedExtends)) } : {}),
    ...(Number.isFinite(r.closedUnables) ? { closedUnables: Math.max(0, Math.round(r.closedUnables)) } : {}),
    ...(Number.isFinite(r.seq) ? { seq: Math.max(0, Math.round(r.seq)) } : {}),
    ...(Number.isFinite(r.lastPilotKeyT) ? { lastPilotKeyT: r.lastPilotKeyT } : {}),
    ...(typeof r.lastPilotKeyId === 'string' ? { lastPilotKeyId: r.lastPilotKeyId.slice(0, 32) } : {}),
    ...(Number.isFinite(r.lastPilotKeySeqGroup) ? { lastPilotKeySeqGroup: Math.max(0, Math.round(r.lastPilotKeySeqGroup)) } : {}),
    ...(typeof r.lastPilotKind === 'string' ? { lastPilotKind: r.lastPilotKind.slice(0, 48) } : {}),
    ...(typeof r.lastPilotText === 'string' ? { lastPilotText: r.lastPilotText.slice(0, 160) } : {}),
    ...(Number.isFinite(r.lastPilotPriority) ? { lastPilotPriority: Math.max(0, Math.min(3, Math.round(r.lastPilotPriority))) } : {}),
    ...(typeof r.lastPilotSourceId === 'string' ? { lastPilotSourceId: r.lastPilotSourceId.slice(0, 32) } : {}),
    ...(typeof r.lastPilotCueTargetId === 'string' ? { lastPilotCueTargetId: r.lastPilotCueTargetId.slice(0, 32) } : {}),
    ...(Number.isFinite(r.queueWaitSumSec) ? { queueWaitSumSec: Math.max(0, r.queueWaitSumSec) } : {}),
    ...(Number.isFinite(r.queueWaitCount) ? { queueWaitCount: Math.max(0, Math.round(r.queueWaitCount)) } : {}),
    ...(Number.isFinite(r.maxQueueWaitSec) ? { maxQueueWaitSec: Math.max(0, r.maxQueueWaitSec) } : {}),
    ...(Number.isFinite(r.unseqFlyThroughs) ? { unseqFlyThroughs: Math.max(0, Math.round(r.unseqFlyThroughs)) } : {}),
    ...(Number.isFinite(r.unclearedGoArounds) ? { unclearedGoArounds: Math.max(0, Math.round(r.unclearedGoArounds)) } : {}),
    ...(Number.isFinite(r.pflDelays) ? { pflDelays: Math.max(0, Math.round(r.pflDelays)) } : {}),
  };
  const towerPairLastT = {};
  const tplKeys = Object.keys(tpl);
  for (let i = 0; i < tplKeys.length && i < MAX_TOWER_PAIR_LAST_T; i++) {
    const k = tplKeys[i];
    if (FORBIDDEN_KEY_SET.has(k) || typeof k !== 'string' || k.length > 64) continue;
    const v = tpl[k];
    if (!Number.isFinite(v)) return null;
    towerPairLastT[k] = v;
  }
  const commsLog = [];
  const startIdx = Math.max(0, log.length - MAX_REPLAY_COMMS_LOG);
  for (let i = startIdx; i < log.length; i++) {
    const entry = log[i];
    if (!isPlainObject(entry) || !Number.isFinite(entry.t) || !Number.isFinite(entry.untilT)) return null;
    commsLog.push({
      t: entry.t,
      untilT: entry.untilT,
      speaker: typeof entry.speaker === 'string' ? entry.speaker.slice(0, 32) : 'PILOT',
      role: entry.role === 'tower' ? 'tower' : 'pilot',
      kind: typeof entry.kind === 'string' ? entry.kind.slice(0, 48) : '',
      text: typeof entry.text === 'string' ? entry.text.slice(0, 160) : '',
      steppedOn: Boolean(entry.steppedOn),
      ...(typeof entry.freq === 'string' ? { freq: entry.freq.slice(0, 16) } : {}),
      ...(Number.isFinite(entry.priority) ? { priority: Math.max(0, Math.min(3, Math.round(entry.priority))) } : {}),
    });
  }
  let radioQueue;
  if (rawRadioState.radioQueue !== undefined) {
    if (!Array.isArray(rawRadioState.radioQueue) || rawRadioState.radioQueue.length > MAX_REPLAY_RADIO_QUEUE) return null;
    radioQueue = [];
    for (let i = 0; i < rawRadioState.radioQueue.length; i++) {
      const q = rawRadioState.radioQueue[i];
      if (!isPlainObject(q)) return null;
      if (
        !Number.isFinite(q.queuedAtT)
        || !Number.isFinite(q.txSec) || q.txSec <= 0 || q.txSec > 10
        || !Number.isFinite(q.gapAfterSec) || q.gapAfterSec < 0 || q.gapAfterSec > 10
        || !Number.isFinite(q.priority) || q.priority < 0 || q.priority > 3
        || !Number.isFinite(q.seqGroup)
      ) {
        return null;
      }
      if (q.role !== 'tower' && q.role !== 'pilot') return null;
      if (typeof q.speaker !== 'string' || typeof q.kind !== 'string' || typeof q.text !== 'string') return null;
      radioQueue.push({
        id: typeof q.id === 'string' ? q.id.slice(0, 32) : '',
        queuedAtT: q.queuedAtT,
        txSec: q.txSec,
        gapAfterSec: q.gapAfterSec,
        priority: Math.round(q.priority),
        role: q.role,
        speaker: q.speaker.slice(0, 32),
        kind: q.kind.slice(0, 48),
        text: q.text.slice(0, 160),
        sourceId: typeof q.sourceId === 'string' ? q.sourceId.slice(0, 32) : null,
        cueTargetId: typeof q.cueTargetId === 'string' ? q.cueTargetId.slice(0, 32) : null,
        seqGroup: Math.max(0, Math.round(q.seqGroup)),
        ...(Number.isFinite(q.earliestTxT) ? { earliestTxT: q.earliestTxT } : {}),
        ...(q.clearsLanding === 0 || q.clearsLanding === 1 ? { clearsLanding: q.clearsLanding } : {}),
        ...(q.siResult === -1 || q.siResult === 0 || q.siResult === 1 ? { siResult: q.siResult } : {}),
      });
    }
  }
  return {
    radio,
    towerPairLastT,
    commsLog,
    ...(radioQueue !== undefined ? { radioQueue } : {}),
  };
}

function sanitizePilotStatsState(rawStats) {
  if (!isPlainObject(rawStats)) return null;
  const out = {};
  const keys = ['perchSpreadSumSq', 'perchSpreadCount', 'altErrSumSq', 'altErrSamples', 'unstableGoArounds'];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (rawStats[k] === undefined) continue;
    if (!Number.isFinite(rawStats[k]) || rawStats[k] < 0) return null;
    out[k] = rawStats[k];
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizePflStatsState(rawStats) {
  if (!isPlainObject(rawStats)) return null;
  const out = {};
  const keys = ['pflStarted', 'pflLanded', 'pflGoAround', 'pflEjected'];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (rawStats[k] === undefined) continue;
    if (!Number.isFinite(rawStats[k]) || rawStats[k] < 0) return null;
    out[k] = rawStats[k];
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeGroundStatsState(rawStats) {
  if (!isPlainObject(rawStats)) return null;
  const out = {};
  const intKeys = ['groundDepartureCount', 'holdShortWaitSamples', 'lineUpWaitCount'];
  for (let i = 0; i < intKeys.length; i++) {
    const k = intKeys[i];
    if (rawStats[k] === undefined) continue;
    if (typeof rawStats[k] !== 'number' || !Number.isFinite(rawStats[k]) || rawStats[k] < 0) return null;
    out[k] = Math.round(rawStats[k]);
  }
  const floatKeys = ['holdShortWaitSumSec', 'holdShortMaxWaitSec'];
  for (let i = 0; i < floatKeys.length; i++) {
    const k = floatKeys[i];
    if (rawStats[k] === undefined) continue;
    if (typeof rawStats[k] !== 'number' || !Number.isFinite(rawStats[k]) || rawStats[k] < 0) return null;
    out[k] = rawStats[k];
  }
  if (Object.keys(out).length === 0) return null;
  if ((out.holdShortWaitSamples ?? 0) === 0) {
    out.holdShortWaitSumSec = 0;
  }
  return out;
}

function sanitizeFormationStatsState(rawStats) {
  if (!isPlainObject(rawStats)) return null;
  const intCount = (v) => (Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
  return {
    formationPairCount: intCount(rawStats.formationPairCount),
    ohbStreamCount: intCount(rawStats.ohbStreamCount),
    gulapCount: intCount(rawStats.gulapCount),
    gulapClosedCount: intCount(rawStats.gulapClosedCount),
    siWingLandCount: intCount(rawStats.siWingLandCount),
  };
}

/** Hydrates a JSON-serialized snapshot back into the exact shape `sim.restore()` expects (`Float64Array` trails). */
export function hydrateSnapshotFromJson(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.aircraft) || !Number.isInteger(raw.steps) || !Number.isFinite(raw.t)) {
    return null;
  }
  if (hasForbiddenTreeKey(raw)) {
    throw new Error('Rejected replay snapshot: contains forbidden property name.');
  }
  const radioState = sanitizeRadioState(raw.radioState);
  const pilotStatsState = sanitizePilotStatsState(raw.pilotStatsState);
  const pflStatsState = sanitizePflStatsState(raw.pflStatsState);
  const groundStatsState = sanitizeGroundStatsState(raw.groundStatsState);
  const formationStatsState = sanitizeFormationStatsState(raw.formationStatsState);
  return {
    t: raw.t,
    steps: raw.steps,
    dice: raw.dice,
    aircraft: raw.aircraft.map((a) => {
      const copy = structuredClone(a);
      const rawTrail = copy.trail;
      if (rawTrail instanceof Float64Array) {
        copy.trail = rawTrail;
      } else if (Array.isArray(rawTrail)) {
        copy.trail = Float64Array.from(rawTrail);
      } else {
        copy.trail = new Float64Array(0);
      }
      return copy;
    }),
    stacked: raw.stacked ? structuredClone(raw.stacked) : { log: [], open: [] },
    tally: raw.tally ? structuredClone(raw.tally) : {},
    ...(radioState ? { radioState } : {}),
    ...(pilotStatsState ? { pilotStatsState } : {}),
    ...(pflStatsState ? { pflStatsState } : {}),
    ...(groundStatsState ? { groundStatsState } : {}),
    ...(formationStatsState ? { formationStatsState } : {}),
    ...extractSnapshotMetaFields(raw),
  };
}

/**
 * Deterministic live-replay driver for recorded Monte Carlo 10 s turnover boundaries (`clearFinished` + replacement
 * `spawn` + `setPattern` + `spawnPflFromArea`). Applies each action once at its exact `0.05 s` step boundary as the
 * live sim advances forward, so Play, `+10 s`, Rewind, Reset, and `CPA -15s` stay 1:1 with the headless study.
 */
export function createReplayActionApplier(sim, replayActions = [], rootSnapshot = null) {
  const actions = Array.isArray(replayActions)
    ? replayActions
      .filter((a) => isPlainObject(a) && Number.isInteger(a.step) && a.step >= 0)
      .map((a) => structuredClone(a))
      .sort((p, q) => p.step - q.step)
    : [];
  const appliedSteps = new Set();

  function applyAction(act) {
    if (appliedSteps.has(act.step)) return;
    appliedSteps.add(act.step);
    if (act.clearFinished && typeof sim.clearFinished === 'function') {
      sim.clearFinished();
    }
    if (Array.isArray(act.intents) && typeof sim.setIntent === 'function') {
      for (const it of act.intents) {
        if (!it || typeof it.id !== 'string' || typeof it.intent !== 'string') continue;
        try {
          sim.setIntent(it.id, it.intent, it.lock ? { lock: true } : undefined);
        } catch {
          // Ignore if callsign is already inactive after rewind/seek
        }
      }
    }
    if (Array.isArray(act.commands) && typeof sim.command === 'function') {
      for (const cmd of act.commands) {
        if (!cmd || typeof cmd.id !== 'string' || typeof cmd.action !== 'string') continue;
        try {
          sim.command(cmd.id, cmd.action, cmd.options);
        } catch {
          // Ignore if callsign is already inactive after rewind/seek
        }
      }
    }
    if (Array.isArray(act.spawns)) {
      for (const sp of act.spawns) {
        try {
          const { pattern, ...spawnArgs } = sp;
          sim.spawn({
            ...spawnArgs,
            delaySec: Number.isFinite(spawnArgs.delaySec) ? spawnArgs.delaySec : 0,
          });
          if (pattern && typeof sim.setPattern === 'function') sim.setPattern(sp.id, pattern);
        } catch {
          // Ignore if callsign is already active after a rewind/seek boundary
        }
      }
    }
    if (Array.isArray(act.pflSpawns) && typeof sim.spawnPflFromArea === 'function') {
      for (const pf of act.pflSpawns) {
        try {
          sim.spawnPflFromArea({
            ...pf,
            ...(pf.intent ? { intent: pf.intent } : {}),
          });
        } catch {
          // Ignore duplicate callsign on rewind/re-entry
        }
      }
    }
    if (Array.isArray(act.alphaSpawns) && typeof sim.spawnAtAlpha === 'function') {
      for (const ap of act.alphaSpawns) {
        if (!ap || typeof ap.id !== 'string') continue;
        try {
          sim.spawnAtAlpha({
            id: ap.id,
            type: typeof ap.type === 'string' ? ap.type : 'CT-156',
            pattern: ap.pattern === 'si' ? 'si' : 'ohb',
            intent: ap.intent === 'full_stop' || ap.intent === 'go_around' ? ap.intent : 'touch_and_go',
            ...(Number.isInteger(ap.slotIdx) ? { slotIdx: ap.slotIdx } : {}),
            delaySec: 0,
          });
        } catch {
          // Ignore duplicate callsign or full slot on rewind/re-entry
        }
      }
    }
    if (Array.isArray(act.formationSpawns) && typeof sim.spawnTwoShip === 'function') {
      for (const fp of act.formationSpawns) {
        if (!fp || typeof fp.leadId !== 'string' || typeof fp.wingId !== 'string') continue;
        try {
          sim.spawnTwoShip({
            mode: fp.mode,
            ...(Number.isFinite(fp.milesBack) ? { milesBack: fp.milesBack } : {}),
            delaySec: Number.isFinite(fp.delaySec) ? fp.delaySec : 0,
            ...(fp.intent ? { intent: fp.intent } : {}),
            leadId: fp.leadId,
            wingId: fp.wingId,
          });
        } catch {
          // Ignore duplicate callsign on rewind/re-entry
        }
      }
    }
  }

  function hasAppliedAtOrAfter(step) {
    for (const s of appliedSteps) {
      if (s >= step) return true;
    }
    return false;
  }

  function hasAppliedMutationAtOrBefore(step) {
    for (let i = 0; i < actions.length; i++) {
      const act = actions[i];
      if (act.step > step) break;
      if (!appliedSteps.has(act.step)) continue;
      if (act.clearFinished || act.commands?.length || act.intents?.length) return true;
    }
    return false;
  }

  function shouldRestoreFromRoot(step) {
    return Boolean(rootSnapshot && (hasAppliedAtOrAfter(step) || hasAppliedMutationAtOrBefore(step)));
  }

  function advanceToStep(wantedStep) {
    const startSteps = sim.steps;
    if (wantedStep < startSteps) {
      if (shouldRestoreFromRoot(wantedStep)) {
        sim.restore(rootSnapshot);
        appliedSteps.clear();
      } else {
        sim.seekSteps(wantedStep);
        for (const s of appliedSteps) {
          if (s > wantedStep) appliedSteps.delete(s);
        }
        return sim.steps - startSteps;
      }
    } else if (wantedStep === startSteps) {
      for (let i = 0; i < actions.length; i++) {
        const act = actions[i];
        if (act.step < startSteps) continue;
        if (act.step > wantedStep) break;
        if (!appliedSteps.has(act.step)) applyAction(act);
      }
      return 0;
    }
    for (let i = 0; i < actions.length; i++) {
      const act = actions[i];
      if (act.step < sim.steps) continue;
      if (act.step > wantedStep) break;
      if (appliedSteps.has(act.step)) continue;
      if (act.step > sim.steps) sim.seekSteps(act.step);
      applyAction(act);
    }
    if (sim.steps < wantedStep) sim.seekSteps(wantedStep);
    return sim.steps - startSteps;
  }

  return {
    stepTo(targetSec) {
      const wantedStep = Math.floor(targetSec / 0.05 + 1e-9);
      return advanceToStep(wantedStep);
    },
    seekSteps(wantedStep) {
      return advanceToStep(Math.max(0, Math.round(wantedStep)));
    },
    reconcileAfterRewind() {
      const curStep = sim.steps;
      if (!shouldRestoreFromRoot(curStep)) return;
      sim.restore(rootSnapshot);
      appliedSteps.clear();
      advanceToStep(curStep);
    },
    reset() {
      appliedSteps.clear();
    },
    get actionCount() {
      return actions.length;
    },
  };
}

/**
 * Hydrates a complete Rev 3 deterministic replay scenario spec from a cluster `replayExample` or flat event
 * (plus optional fallback scenario & dataset custom designs).
 *
 * @param {Record<string, any>} eventOrExample
 * @param {Record<string, any> | null} [scenarioFallback=null]
 * @param {{ astraDesign?: any, harvardDesign?: any } | null} [datasetDesigns=null]
 * @param {{ leadSec?: number } | number} [opts={}]
 */
export function buildReplaySpec(eventOrExample, scenarioFallback = null, datasetDesigns = null, opts = {}) {
  if (!isPlainObject(eventOrExample)) {
    throw new Error('Cannot replay encounter: missing encounter record.');
  }
  const ev = eventOrExample;
  const scFromEv = isPlainObject(ev.scenario) ? ev.scenario : null;
  const scFallback = isPlainObject(scenarioFallback) ? scenarioFallback : null;
  const designs = isPlainObject(datasetDesigns) ? datasetDesigns : null;

  const pick = (key) => {
    if (ev[key] !== undefined && ev[key] !== null) return ev[key];
    if (scFromEv && scFromEv[key] !== undefined && scFromEv[key] !== null) return scFromEv[key];
    if (scFallback && scFallback[key] !== undefined && scFallback[key] !== null) return scFallback[key];
    return undefined;
  };

  const seed = pick('seed');
  if (typeof seed !== 'number' || !Number.isFinite(seed)) {
    throw new Error('Cannot replay encounter: missing or non-finite simulation seed.');
  }

  const harvards = Math.round(finiteOr(pick('harvards'), 0));
  const grobs = Math.round(finiteOr(pick('grobs'), 0));
  if (!(harvards >= 0 && grobs >= 0 && (harvards + grobs) > 0)) {
    throw new Error('Cannot replay encounter: fleet mix must include at least one aircraft.');
  }

  const { tTriggerSec, tCpaSec, stopAtSec, cpaJumpSec, recordUntilSec } = computeReplayWindow(ev, opts);
  const snapshotKey = replaySnapshotKey(ev, scFallback);
  const rawLat = ev.minLatFt ?? ev.latFt ?? ev.cpa?.latFt;
  const rawVert = ev.minVertFt ?? ev.vertFt ?? ev.cpa?.vertFt;
  const loggedLatFt = (typeof rawLat === 'number' && Number.isFinite(rawLat)) ? rawLat : null;
  const loggedVertFt = (typeof rawVert === 'number' && Number.isFinite(rawVert)) ? rawVert : null;
  const loggedCollision = Boolean(ev.collision || ev.primaryKind === 'collision');

  const track = typeof pick('track') === 'string' && pick('track').trim() ? pick('track').trim() : 'single';
  const regime = typeof pick('regime') === 'string' && pick('regime').trim() ? pick('regime').trim() : 'mixed_si_closed';
  const windBucket = typeof pick('windBucket') === 'string' && pick('windBucket').trim() ? pick('windBucket').trim() : 'custom';
  const studyWind = HAS_OWN.call(MC_STUDY_WINDS, windBucket) ? MC_STUDY_WINDS[windBucket] : null;

  const rawMag = pick('windFromMagDeg');
  const rawTrue = pick('windFromDeg');
  const windFromMagDeg = Number.isFinite(rawMag)
    ? wrapMag(rawMag)
    : (studyWind ? studyWind.windFromMagDeg : (Number.isFinite(rawTrue) ? trueToMagnetic(rawTrue) : 289));
  const windFromDeg = Number.isFinite(rawTrue)
    ? rawTrue
    : (studyWind ? studyWind.windFromDeg : magneticToTrue(windFromMagDeg));
  const windKt = Math.max(0, finiteOr(pick('windKt'), studyWind ? studyWind.windKt : 0));
  const fieldTempC = finiteOr(pick('fieldTempC'), STANDARD_FIELD_TEMP_C);
  const tempTag = normalizeTempTag(pick('tempTag'), fieldTempC);
  const rawDesignLabel = pick('designLabel');
  const designLabel = typeof rawDesignLabel === 'string' && rawDesignLabel.trim() ? rawDesignLabel.trim().slice(0, 120) : undefined;

  const warmupSec = Math.max(0, finiteOr(pick('warmupSec'), MC_DEFAULTS.warmupSec));
  const minDur = Math.max(60, Math.ceil(tTriggerSec - warmupSec + 120));
  const durationSec = Math.max(minDur, finiteOr(pick('durationSec'), MC_DEFAULTS.durationSec));

  const rawProceduresOnly = pick('proceduresOnly');
  const rawTowerMode = pick('towerMode');
  const proceduresOnly = rawProceduresOnly !== undefined
    ? Boolean(rawProceduresOnly)
    : rawTowerMode === 'off'
      ? true
      : rawTowerMode === 'on'
        ? false
        : TOWER_OFF_TRACKS.has(track);

  const rawDeconflict = pick('deconflict');
  const deconflict = rawDeconflict !== undefined
    ? Boolean(rawDeconflict)
    : !(track === 'geo_off_pure' || track === 'geo_off_eject');

  const rawTowerCheck = pick('towerCheckOhbForGrobSi');
  const towerCheckOhbForGrobSi = rawTowerCheck !== undefined ? Boolean(rawTowerCheck) : false;

  const rawFlyThrough = pick('towerFlyThroughStackedBreak');
  const towerFlyThroughStackedBreak = rawFlyThrough !== undefined
    ? Boolean(rawFlyThrough)
    : (track.startsWith('study_') && !proceduresOnly);

  const rawBlindSpot = pick('lowWingBlindSpot');
  const lowWingBlindSpot = rawBlindSpot !== undefined ? Boolean(rawBlindSpot) : track.startsWith('study_');

  const rawClimbAway = pick('climbOutRuleBankAway');
  const climbOutRuleBankAway = rawClimbAway !== undefined ? Boolean(rawClimbAway) : !track.startsWith('study_');

  const rawErrorProfile = pick('errorProfile');
  const errorProfile = typeof rawErrorProfile === 'string' && rawErrorProfile.trim()
    ? rawErrorProfile.trim()
    : ((track === 'study_error_tower_on' || track === 'study_error_tower_off') ? 'student' : 'none');
  const errBase = HAS_OWN.call(MC_ERROR_PROFILES, errorProfile)
    ? MC_ERROR_PROFILES[errorProfile]
    : MC_ERROR_PROFILES.none;

  const perchAnywayShare = finiteOr(pick('perchAnywayShare'), errBase.perchAnywayShare);
  const reactionDelaySec = finiteOr(pick('reactionDelaySec'), errBase.reactionDelaySec);
  const shortExtendShare = finiteOr(pick('shortExtendShare'), errBase.shortExtendShare);
  const shortExtendTargetFt = finiteOr(pick('shortExtendTargetFt'), errBase.shortExtendTargetFt);
  const altWanderShare = finiteOr(pick('altWanderShare'), errBase.altWanderShare);
  const altWanderFt = finiteOr(pick('altWanderFt'), errBase.altWanderFt);

  const siCatchUpLowApproach = pick('siCatchUpLowApproach') !== false;
  const plannedStackNoMove = pick('plannedStackNoMove') !== false;
  const grobInitialMoveOver = pick('grobInitialMoveOver') !== false;
  const rawNoRwyBusy = pick('noRunwayBusy');
  const noRunwayBusy = rawNoRwyBusy !== undefined ? Boolean(rawNoRwyBusy) : track === 'geo_off_pure';
  const rawNoEject = pick('noEjectOnCollision');
  const noEjectOnCollision = rawNoEject !== undefined ? Boolean(rawNoEject) : track === 'geo_off_pure';

  const rawPilotProfile = pick('pilotProfile');
  const pilotProfile = typeof rawPilotProfile === 'string' && HAS_OWN.call(PILOT_PROFILES, rawPilotProfile)
    ? rawPilotProfile
    : 'ideal';
  const pilotActive = isPilotProfileActive(pilotProfile);
  const flyingDeviations = pilotActive && Boolean(pick('flyingDeviations'));
  const oodaPerception = pilotActive && Boolean(pick('oodaPerception'));
  const vhfClearanceQueue = Boolean(pick('vhfClearanceQueue'));
  const annexJRadio = Boolean(pick('annexJRadio') || vhfClearanceQueue);
  const groundDepartures = Boolean(pick('groundDepartures'));
  const pilotSeed = finiteOr(pick('pilotSeed'), seed);
  const rawPilotParamVer = pick('pilotParamVersion');
  const pilotParamVersion = pilotActive
    ? (typeof rawPilotParamVer === 'string' && rawPilotParamVer.trim() ? rawPilotParamVer.trim() : PILOT_PARAM_VERSION)
    : undefined;
  const pflMode = normalizePflMode(pick('pflMode'));
  const arrivalWaves = normalizeArrivalWaves(pick('arrivalWaves'));
  const formationShare = normalizeFormationShare(pick('formationShare'));

  const rawAstra = pick('astraDesign') ?? designs?.astraDesign ?? null;
  const rawHarvard = pick('harvardDesign') ?? designs?.harvardDesign ?? null;
  const rawPolicy = pick('policy') ?? designs?.policy ?? null;
  const astraDesign = isPlainObject(rawAstra) ? structuredClone(rawAstra) : null;
  const harvardDesign = isPlainObject(rawHarvard) ? structuredClone(rawHarvard) : null;
  const policy = normalizeOptionalPolicy(rawPolicy);

  const scenarioId = typeof pick('scenarioId') === 'string' && pick('scenarioId').trim()
    ? pick('scenarioId').trim()
    : `replay_${harvards}H_${grobs}G_s${seed}`;

  const spec = {
    scenarioId,
    seed,
    track,
    regime,
    harvards,
    grobs,
    windBucket,
    windFromMagDeg,
    windFromDeg,
    windKt,
    fieldTempC,
    tempTag,
    ...(designLabel ? { designLabel } : {}),
    warmupSec,
    durationSec,
    deconflict,
    proceduresOnly,
    towerMode: proceduresOnly ? 'off' : 'on',
    towerCheckOhbForGrobSi: towerCheckOhbForGrobSi || (policy?.towerGrobSiPolicy === 'si_plus_ohb_predict' && !proceduresOnly),
    towerFlyThroughStackedBreak,
    lowWingBlindSpot: pilotActive ? true : lowWingBlindSpot,
    climbOutRuleBankAway,
    errorProfile,
    perchAnywayShare: pilotActive ? 0 : perchAnywayShare,
    reactionDelaySec: pilotActive ? 0 : reactionDelaySec,
    shortExtendShare: pilotActive ? 0 : shortExtendShare,
    shortExtendTargetFt,
    altWanderShare: pilotActive ? 0 : altWanderShare,
    altWanderFt: pilotActive ? 0 : altWanderFt,
    siCatchUpLowApproach,
    plannedStackNoMove,
    grobInitialMoveOver,
    noRunwayBusy,
    noEjectOnCollision,
    pilotProfile,
    flyingDeviations,
    oodaPerception,
    annexJRadio,
    vhfClearanceQueue,
    groundDepartures,
    arrivalWaves,
    ...(formationShare > 0 ? { formationShare } : {}),
    pilotSeed,
    ...(pilotParamVersion ? { pilotParamVersion } : {}),
    pflMode,
    astraDesign,
    harvardDesign,
    ...(policy ? { policy } : {}),
  };

  const idA = typeof ev.idA === 'string' && ev.idA.trim() ? ev.idA.trim() : null;
  const idB = typeof ev.idB === 'string' && ev.idB.trim() ? ev.idB.trim() : null;
  const kind = typeof ev.primaryKind === 'string' && ev.primaryKind.trim() ? ev.primaryKind.trim() : 'encounter';
  const pairText = idA && idB ? `${idA} vs ${idB}` : (idA ?? 'aircraft');
  const label = `${kind} (${pairText}) · t=${Math.round(tTriggerSec)}s · ${harvards}H/${grobs}G · ${windFromMagDeg}°M/${Math.round(windKt)}kt`;

  return {
    spec,
    tTriggerSec,
    tCpaSec,
    stopAtSec,
    cpaJumpSec,
    recordUntilSec,
    snapshotKey,
    loggedLatFt,
    loggedVertFt,
    loggedCollision,
    idA,
    idB,
    label,
  };
}

/** Maps a replay view mode to the Traffic screen's 2D/3D view setting and 2-tier 3D camera state. */
export function cameraStateForReplay(viewMode) {
  switch (viewMode) {
    case '3d-chase':
    case 'chase':
      return { view: '3d', camera: { mount: 'chase', aim: 'boresight', seat: 'front' } };
    case '3d-tower':
    case 'tower':
      return { view: '3d', camera: { mount: 'tower', aim: 'track', seat: 'front' } };
    case '3d-cockpit':
    case 'cockpit':
      return { view: '3d', camera: { mount: 'cockpit', aim: 'boresight', seat: 'front' } };
    case '2d':
    default:
      return { view: '2d', camera: null };
  }
}

/**
 * Copies every route and procedural knob from `replaySetup` onto the mutable live `setup` in-place
 * (preserving object identity for `sim`, `map`, `view3d`, and `aircraftPanel`), places temperature- and
 * design-dependent route points, restores `snapshot` into `sim`, and pauses `clock`.
 */
export function applyReplaySnapshotToLive({ sim, setup, clock, replaySetup, snapshot, eventMeta = null }) {
  if (!sim || !setup || !clock) {
    throw new Error('Cannot apply replay snapshot: live sim, setup, and clock are required.');
  }
  if (!snapshot) {
    throw new Error('Cannot apply replay snapshot: missing simulation snapshot.');
  }
  const sourceSetup = replaySetup ?? (eventMeta?.spec ? buildScenarioSetup(eventMeta.spec) : null);
  if (!sourceSetup) {
    throw new Error('Cannot apply replay snapshot: missing replay setup.');
  }

  // Mutate live `setup` in-place so existing references held by `sim`, `map`, `view3d`, and `aircraftPanel` stay bound.
  setup.name = sourceSetup.name ?? setup.name;
  if (sourceSetup.anchor) setup.anchor = structuredClone(sourceSetup.anchor);
  if (Array.isArray(sourceSetup.routes)) setup.routes = structuredClone(sourceSetup.routes);
  setup.aircraft = [];
  if (sourceSetup.routeOptions) setup.routeOptions = structuredClone(sourceSetup.routeOptions);
  if (sourceSetup.conflictLimits) setup.conflictLimits = structuredClone(sourceSetup.conflictLimits);
  if (sourceSetup.stackedLimits) setup.stackedLimits = structuredClone(sourceSetup.stackedLimits);
  setup.windFromDeg = sourceSetup.windFromDeg;
  setup.windKt = sourceSetup.windKt;
  const restoredTempC = finiteOr(
    sourceSetup.fieldTempC,
    finiteOr(snapshot?.fieldTempC, finiteOr(eventMeta?.spec?.fieldTempC, STANDARD_FIELD_TEMP_C)),
  );
  setup.fieldTempC = restoredTempC;
  setup.tempTag = normalizeTempTag(
    eventMeta?.spec?.tempTag ?? snapshot?.tempTag ?? sourceSetup.tempTag,
    restoredTempC,
  );
  const srcDesignLabel = eventMeta?.spec?.designLabel ?? snapshot?.designLabel ?? sourceSetup.designLabel;
  if (typeof srcDesignLabel === 'string' && srcDesignLabel.trim()) {
    setup.designLabel = srcDesignLabel.trim().slice(0, 120);
  } else {
    delete setup.designLabel;
  }
  setup.deconflict = Boolean(sourceSetup.deconflict);
  setup.proceduresOnly = Boolean(sourceSetup.proceduresOnly);
  setup.grobStraightInSpacingFt = finiteOr(sourceSetup.grobStraightInSpacingFt, 2000);
  setup.randomize = sourceSetup.randomize !== false;
  if (sourceSetup.randomizeOdds) setup.randomizeOdds = structuredClone(sourceSetup.randomizeOdds);
  else delete setup.randomizeOdds;
  delete setup.randomizeSharePct;
  delete setup.pfl;
  setup.plannedStackNoMove = sourceSetup.plannedStackNoMove !== false;
  setup.grobInitialMoveOver = sourceSetup.grobInitialMoveOver !== false;
  setup.siCatchUpLowApproach = sourceSetup.siCatchUpLowApproach !== false;
  setup.towerCheckOhbForGrobSi = sourceSetup.towerCheckOhbForGrobSi === true;
  setup.towerFlyThroughStackedBreak = sourceSetup.towerFlyThroughStackedBreak === true;
  setup.lowWingBlindSpot = sourceSetup.lowWingBlindSpot === true;
  setup.climbOutRuleBankAway = sourceSetup.climbOutRuleBankAway !== false;
  setup.perchAnywayShare = finiteOr(sourceSetup.perchAnywayShare, 0);
  setup.reactionDelaySec = finiteOr(sourceSetup.reactionDelaySec, 0);
  setup.shortExtendShare = finiteOr(sourceSetup.shortExtendShare, 0);
  setup.shortExtendTargetFt = finiteOr(sourceSetup.shortExtendTargetFt, 2000);
  setup.altWanderShare = finiteOr(sourceSetup.altWanderShare, 0);
  setup.altWanderFt = finiteOr(sourceSetup.altWanderFt, 0);
  setup.harvardLaterBreak = sourceSetup.harvardLaterBreak !== false;
  setup.grobLaterBreakFromRollout = sourceSetup.grobLaterBreakFromRollout !== false;
  applyPolicySetupFields(setup, sourceSetup);
  setup.noRunwayBusy = Boolean(eventMeta?.spec?.noRunwayBusy ?? sourceSetup.noRunwayBusy);
  setup.noEjectOnCollision = Boolean(eventMeta?.spec?.noEjectOnCollision ?? sourceSetup.noEjectOnCollision);
  const rawSrcPilot = sourceSetup.pilotProfile ?? eventMeta?.spec?.pilotProfile ?? snapshot?.pilotProfile;
  const srcPilotProfile = typeof rawSrcPilot === 'string' && HAS_OWN.call(PILOT_PROFILES, rawSrcPilot)
    ? rawSrcPilot
    : 'ideal';
  const srcPilotActive = isPilotProfileActive(srcPilotProfile);
  setup.pilotProfile = srcPilotProfile;
  setup.flyingDeviations = srcPilotActive && Boolean(sourceSetup.flyingDeviations ?? eventMeta?.spec?.flyingDeviations);
  setup.oodaPerception = srcPilotActive && Boolean(sourceSetup.oodaPerception ?? eventMeta?.spec?.oodaPerception);
  setup.vhfClearanceQueue = Boolean(sourceSetup.vhfClearanceQueue ?? eventMeta?.spec?.vhfClearanceQueue ?? snapshot?.vhfClearanceQueue);
  setup.annexJRadio = Boolean((sourceSetup.annexJRadio ?? eventMeta?.spec?.annexJRadio ?? snapshot?.annexJRadio) || setup.vhfClearanceQueue);
  setup.groundDepartures = Boolean(sourceSetup.groundDepartures ?? eventMeta?.spec?.groundDepartures ?? snapshot?.groundDepartures);
  const srcPilotSeed = finiteOr(sourceSetup.pilotSeed, finiteOr(eventMeta?.spec?.pilotSeed, finiteOr(eventMeta?.seed, NaN)));
  if (Number.isFinite(srcPilotSeed)) setup.pilotSeed = srcPilotSeed;
  else delete setup.pilotSeed;
  delete setup.pilotOverrides;
  setup.pflMode = normalizePflMode(eventMeta?.spec?.pflMode ?? snapshot?.pflMode ?? sourceSetup.pflMode);
  setup.arrivalWaves = normalizeArrivalWaves(sourceSetup.arrivalWaves ?? eventMeta?.spec?.arrivalWaves ?? snapshot?.arrivalWaves);
  setup.formationShare = normalizeFormationShare(sourceSetup.formationShare ?? eventMeta?.spec?.formationShare ?? snapshot?.formationShare);
  setup.settings = sourceSetup.settings ? structuredClone(sourceSetup.settings) : { closedPatternBankDeg: 50 };

  // Re-apply weather & custom pattern points in the exact same order as `sim.js:createSim`.
  setFieldTemperature(setup.fieldTempC);
  if (setup.routes?.some((r) => r.id === 'PAT1' && r.design)) placeHarvardPoints(setup.routes);
  placeStraightInDescent(setup.routes);
  placeAstraPoints(setup.routes);

  // Synchronize `sim`'s closure `seed` (used by `randomizeTick`, `perchRoll`, `shortExtRoll`, `altWander`)
  // before restoring the snapshot so pressing Play continues the exact deterministic Monte Carlo run.
  const replaySeed = Number.isFinite(eventMeta?.seed)
    ? eventMeta.seed
    : (Number.isFinite(eventMeta?.spec?.seed)
      ? eventMeta.spec.seed
      : (Number.isFinite(eventMeta?.scenario?.seed)
        ? eventMeta.scenario.seed
        : (Number.isFinite(sourceSetup?.seed) ? sourceSetup.seed : null)));
  if (replaySeed !== null && typeof sim.rebuild === 'function') {
    sim.rebuild({ seed: replaySeed });
  }

  sim.restore(snapshot);
  clock.pause();

  const liveState = typeof sim.state === 'function' ? sim.state() : { aircraft: [] };
  return {
    t: sim.t,
    targetId: eventMeta?.idA ?? null,
    partnerId: eventMeta?.idB ?? null,
    aircraftCount: Array.isArray(liveState?.aircraft) ? liveState.aircraft.length : 0,
  };
}

/** Clears opt-in Monte Carlo study flags from a live setup when returning to normal Traffic scenarios. */
export function clearReplayStudyFlags(setup) {
  if (!setup || typeof setup !== 'object') return;
  for (let i = 0; i < REPLAY_STUDY_DELETE_KEYS.length; i++) {
    delete setup[REPLAY_STUDY_DELETE_KEYS[i]];
  }
  setup.fieldTempC = STANDARD_FIELD_TEMP_C;
  setFieldTemperature(STANDARD_FIELD_TEMP_C);
  setup.pilotProfile = 'ideal';
  setup.flyingDeviations = false;
  setup.oodaPerception = false;
  setup.annexJRadio = false;
  setup.vhfClearanceQueue = false;
}

/**
 * Manages a cancelable dedicated Web Worker lifecycle for deterministic encounter replays.
 * Starting a new replay, calling `cancel()`, or calling `dispose()` immediately terminates any in-flight worker.
 */
export function createReplayController({ createWorker = null } = {}) {
  const workerFactory = typeof createWorker === 'function'
    ? createWorker
    : () => new Worker(new URL('./hotspot-worker.js', import.meta.url), { type: 'module' });

  let activeWorker = null;
  let activeReject = null;
  let reqSeq = 0;
  let activeToken = 0;
  let disposed = false;

  function terminateActive(reason = null) {
    activeToken++;
    const worker = activeWorker;
    const reject = activeReject;
    activeWorker = null;
    activeReject = null;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        // Ignore termination errors
      }
    }
    if (reject && reason) reject(reason);
  }

  function makeCancelError(message = 'Replay cancelled.') {
    const err = new Error(message);
    err.name = 'AbortError';
    /** @type {any} */ (err).cancelled = true;
    /** @type {any} */ (err).canceled = true;
    return err;
  }

  function cancel() {
    terminateActive(makeCancelError('Replay cancelled.'));
  }

  function dispose() {
    disposed = true;
    terminateActive(makeCancelError('Hot-Spot replay controller disposed.'));
  }

  function run({ eventOrExample, scenario = null, datasetDesigns = null, leadSec = null, embeddedSnapshot = null, onProgress = null } = {}) {
    if (disposed) {
      return Promise.reject(new Error('Replay controller has been disposed.'));
    }

    // Cancel any prior in-flight replay immediately.
    terminateActive(makeCancelError('Superseded by a newer replay request.'));

    let built;
    try {
      const winOpts = Number.isFinite(leadSec) && leadSec >= 0 ? { leadSec } : {};
      built = buildReplaySpec(eventOrExample, scenario, datasetDesigns, winOpts);
    } catch (err) {
      return Promise.reject(err);
    }

    // Fast path: pre-baked root-cause snapshot embedded in the dataset (0 ms load, 100% OS/browser-exact).
    if (isPlainObject(embeddedSnapshot) && isPlainObject(embeddedSnapshot.snapshot)) {
      try {
        const hydrated = hydrateSnapshotFromJson(embeddedSnapshot.snapshot);
        if (hydrated) {
          const setup = buildScenarioSetup(built.spec);
          const startSec = Number.isFinite(embeddedSnapshot.startSec) ? embeddedSnapshot.startSec : hydrated.t;
          if (typeof onProgress === 'function') {
            onProgress({ t: startSec, targetSec: startSec, fraction: 1 });
          }
          return Promise.resolve({
            setup,
            replaySetup: setup,
            snapshot: hydrated,
            elapsedSec: hydrated.t,
            spawns: null,
            spawnFailures: null,
            replayActions: Array.isArray(embeddedSnapshot.replayActions) ? structuredClone(embeddedSnapshot.replayActions) : [],
            verification: embeddedSnapshot.verification
              ? { ...embeddedSnapshot.verification, source: 'baked' }
              : { status: 'baked', source: 'baked' },
            source: 'baked',
            replayMeta: built,
            spec: built.spec,
            tTriggerSec: built.tTriggerSec,
            tCpaSec: built.tCpaSec,
            stopAtSec: startSec,
            cpaJumpSec: built.cpaJumpSec,
            idA: built.idA,
            idB: built.idB,
            label: built.label,
          });
        }
      } catch {
        // Fall through to deterministic worker re-simulation if embedded snapshot is malformed
      }
    }

    const reqId = ++reqSeq;
    const token = ++activeToken;

    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = workerFactory();
      } catch (err) {
        reject(new Error(`Could not start replay worker: ${err?.message ?? err}`));
        return;
      }

      activeWorker = worker;
      activeReject = reject;

      const finish = (fn, value) => {
        if (token !== activeToken) return;
        activeWorker = null;
        activeReject = null;
        worker.onmessage = null;
        worker.onerror = null;
        try {
          worker.terminate();
        } catch {
          // Ignore termination errors
        }
        fn(value);
      };

      worker.onmessage = (event) => {
        if (token !== activeToken) return;
        const msg = event?.data ?? {};
        if (msg.id !== undefined && msg.id !== reqId) return;
        if (msg.type === 'progress') {
          if (typeof onProgress === 'function') {
            onProgress({
              t: msg.t,
              targetSec: msg.targetSec,
              fraction: msg.fraction,
            });
          }
          return;
        }
        if (msg.ok) {
          finish(resolve, {
            setup: msg.setup,
            replaySetup: msg.setup,
            snapshot: msg.snapshot,
            elapsedSec: msg.elapsedSec,
            spawns: msg.spawns,
            spawnFailures: msg.spawnFailures,
            replayActions: Array.isArray(msg.replayActions) ? msg.replayActions : [],
            verification: msg.verification ? { ...msg.verification, source: 'resim' } : null,
            source: 'resim',
            replayMeta: built,
            spec: built.spec,
            tTriggerSec: built.tTriggerSec,
            tCpaSec: built.tCpaSec,
            stopAtSec: Number.isFinite(msg.elapsedSec) ? msg.elapsedSec : built.stopAtSec,
            cpaJumpSec: built.cpaJumpSec,
            idA: built.idA,
            idB: built.idB,
            label: built.label,
          });
        } else {
          finish(reject, new Error(msg.error || 'Replay worker failed to compute snapshot.'));
        }
      };

      worker.onerror = (event) => {
        if (token !== activeToken) return;
        const detail = event?.message ? `: ${event.message}` : '';
        finish(reject, new Error(`Replay worker error${detail}`));
      };

      try {
        worker.postMessage({
          id: reqId,
          cmd: 'replayUntil',
          spec: built.spec,
          stopAtSec: built.stopAtSec,
          tTriggerSec: built.tTriggerSec,
          tCpaSec: built.tCpaSec,
          recordActionsUntilSec: built.recordUntilSec,
          verifyCpa: {
            idA: built.idA,
            idB: built.idB,
            cpaT: built.tCpaSec ?? built.tTriggerSec,
            loggedLatFt: built.loggedLatFt,
            loggedVertFt: built.loggedVertFt,
            loggedCollision: built.loggedCollision,
          },
          requireIds: [built.idA, built.idB].filter((id) => Boolean(id) && !SYNTHETIC_ACTOR_IDS.has(id)),
        });
      } catch (err) {
        finish(reject, new Error(`Failed to dispatch replay job: ${err?.message ?? err}`));
      }
    });
  }

  return { run, cancel, dispose };
}
