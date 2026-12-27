// Annex J CH 3 (310.8 MHz) VHF radio engine, priority clearance queue, Catch A closed-pattern
// Tower HITL gate, and per-lap radio state management (TR-263, TR-264, TR-271).
// Per-instance factory (`createSimRadio(ctx)`); holds zero module-level mutable state.
import { ktToFtps, FT_PER_NM } from '../../core/units.js';
import { routePath } from './route.js';
import { flownOf, groupOf } from './path-follower.js';
import { startPflFlight } from './pfl.js';
import {
  PILOT_DT,
  CIRCUIT,
  makePilot,
  bankFor,
  trackForLine,
  lineOf,
  accelFor,
  idleDecel,
  HOLD_RADIUS_FT,
  LEVEL_OFF_SEC,
  ROUTINE_ROLL,
} from './circuit.js';
import { buildAstraStraightIn, ASTRA_POINT } from './astra-circuit.js';
import { astraFor } from './astra-design.js';
import { harvardFor } from './harvard-design.js';
import { DECONFLICT } from './deconflict.js';
import { stampPilotCue } from './pilot-ooda.js';
import { PILOT_SHARED } from './pilot-profiles.js';
import { STREAM_ID, keyedUniform, hashCallsign } from './pilot-brain.js';
import { FLOWN_ID } from './manoeuvres.js';
import { EVADE } from './evade.js';
import { RANDOM, rollFor, pick, oddsFor } from './randomize.js';
import { PATTERN_ALT_FT, THRESHOLD_DATA_ELEV_FT, trueToMagnetic, runwayFrameFt, linedUp } from './airfield.js';
import { legOffsetsFt } from '../../core/geo.js';
import { gFromBankDeg } from '../../core/flight-math.js';
import { iasToTasKt } from './weather.js';
import { perfFor } from './types.js';
import { wrapDeg180, wrapDeg360, compassDegFromVector } from '../../core/angles.js';
import {
  PTT_GAP_SEC,
  CLOSED_UNABLE_PAST_DEP_FT,
  INITIAL_CALL_OUTER_NM,
  VHF_CONTENTION_WINDOW_SEC,
  VHF_STEPPED_ON_GARBLE_SEC,
  VHF_BACKOFF_MIN_SEC,
  VHF_BACKOFF_MAX_SEC,
  VHF_UNSEQ_BREAK_LEAD_FT,
  VHF_UNCLEARED_FINAL_GA_FT,
  VHF_QUEUE_STALE_TTL_SEC,
  VHF_QUEUE_URGENT_TTL_SEC,
  txDurationSec,
  quadrantFromVector,
  dmeFromThresholdNm,
  formatZoneEntryExchange,
  formatInitialExchange,
  formatInitialPflFlyThroughExchange,
  formatInitialGulapFlyThroughExchange,
  formatFinalTurn90Exchange,
  formatLandingClearanceFollowupExchange,
  formatClosedExchange,
  formatClosedDownwindExchange,
  formatStraightInBaseExchange,
  formatStraightIn3DmeExchange,
  formatGulap10DmeExchange,
  formatGulap5DmeExchange,
  formatPflAreaExchange,
  formatPflApproachingHkExchange,
  formatPflReleaseExchange,
  formatPflHighKeyExchange,
  formatPflLowKeyExchange,
  formatPflFinalKeyExchange,
  formatPflOrbitExchange,
  hasUnbrokenInitialTraffic,
  hasPflInsideHighKey,
  willStraightInConflictWithPfl,
  computeInitialSequence,
} from './annex-j-radio.js';
import { isWingLandingXwindExceeded, isCoupledWingman, isFormationProtectedPair } from './formation-recovery.js';

export const NO_RADIO = Object.freeze({
  busyUntilT: -1,
  nextTxT: -1,
  txId: null,
  txRole: null,
  txText: null,
  busySec: 0,
  callCount: 0,
  steppedOnCount: 0,
  towerLastT: -1,
  closedExtends: 0,
  closedUnables: 0,
  seq: 0,
  lastPilotKeyT: -1,
  lastPilotKeyId: null,
  lastPilotKeySeqGroup: 0,
  lastPilotKind: null,
  lastPilotText: null,
  lastPilotPriority: 2,
  lastPilotSourceId: null,
  lastPilotCueTargetId: null,
  queueWaitSumSec: 0,
  queueWaitCount: 0,
  maxQueueWaitSec: 0,
  unseqFlyThroughs: 0,
  unclearedGoArounds: 0,
  pflDelays: 0,
});

const MAX_COMMS_LOG = 80;

const MAX_RADIO_QUEUE = 32;

export function createSimRadio(ctx) {
  const { setup, hotSpotLog, DEFAULT_CONFLICT_LIMITS } = ctx;

  function pushCommsLog(entry) {
    if (ctx.commsLog.length >= MAX_COMMS_LOG) ctx.commsLog.shift();
    ctx.commsLog.push(Object.freeze(entry));
  }

  function resetPerLapRadioFlags(a, { keepWasClosed = false, keepClosedGate = false } = {}) {
    if (!ctx.annexJRadioActive()) {
      if (a.radio !== undefined) delete a.radio;
      return;
    }
    const r = groupOf(a, 'radio');
    r.initCalled = 0;
    r.break90Called = 0;
    r.siBaseCalled = 0;
    r.si3DmeCalled = 0;
    r.dwCalled = 0;
    r.initSequencedAtT = 0;
    r.unseqFlyThroughDone = 0;
    r.landingClearedAtT = 0;
    r.continueIssued = 0;
    r.clearanceFollowupSent = 0;
    r.unclearedGoAroundDone = 0;
    r.siLatched = 0;
    r.siPendingApproved = 0;
    r.siApprovedAtT = 0;
    r.siRefusedAtT = 0;
    if (!keepClosedGate) {
      r.closedExtendLogged = 0;
      r.closedCleared = 0;
    }
    r.rwyBusyClearanceSent = 0;
    if (!keepWasClosed) r.wasClosed = 0;
  }

  function resetPflRadioFlags(a) {
    if (!ctx.annexJRadioActive()) {
      if (a.radio !== undefined) delete a.radio;
      return;
    }
    const r = groupOf(a, 'radio');
    r.pflAreaCalled = 0;
    r.pflApprHkCalled = 0;
    r.pflHkCalled = 0;
    r.pflOrbitCalled = 0;
    r.pflLkCalled = 0;
    r.pflFkCalled = 0;
    r.pflSimCalled = 0;
    r.pflDelayed = 0;
    r.pflReleaseSent = 0;
    r.pflHkPassed = 0;
  }

  function computeVhfRetryEarliestT(snapT, speaker, seqGroup, sourceAc) {
    const callHash = sourceAc?.pilot?.callHash ?? hashCallsign(speaker ?? '');
    const u = keyedUniform(ctx.pilotSeedOf(), (callHash ^ seqGroup) >>> 0, STREAM_ID.ACQ + 200, ctx.steps);
    return Math.round((snapT + VHF_BACKOFF_MIN_SEC + (VHF_BACKOFF_MAX_SEC - VHF_BACKOFF_MIN_SEC) * u) * 20) / 20;
  }

  function purgeQueuedExchangesFor(acId, { keepKinds = null } = {}) {
    if (!ctx.annexJRadioActive() || ctx.radioQueue.length === 0 || !acId) return;
    const inFlightSeq = (ctx.radioQueue.length > 0 && !ctx.radioQueue[0].id.endsWith('_0')) ? ctx.radioQueue[0].seqGroup : 0;
    const dropSet = new Set();
    for (let i = 0; i < ctx.radioQueue.length; i++) {
      const q = ctx.radioQueue[i];
      if (q.id.endsWith('_0') && q.seqGroup !== inFlightSeq && q.sourceId === acId && !(keepKinds && keepKinds.has(q.kind))) {
        dropSet.add(q.seqGroup);
      }
    }
    if (dropSet.size > 0) {
      ctx.radioQueue = ctx.radioQueue.filter((q) => !dropSet.has(q.seqGroup));
    }
  }

  function insertExchangePriority(exEntries) {
    const headPri = exEntries[0]?.priority ?? 2;
    while (ctx.radioQueue.length + exEntries.length > MAX_RADIO_QUEUE) {
      let dropSeq = null;
      let dropPri = -1;
      for (let i = ctx.radioQueue.length - 1; i >= 0; i--) {
        const q = ctx.radioQueue[i];
        const qSeq = q.seqGroup;
        const isInFlight = ctx.radioQueue.length > 0 && ctx.radioQueue[0].seqGroup === qSeq && !ctx.radioQueue[0].id.endsWith('_0');
        if (isInFlight) continue;
        // Find initiating priority of this seqGroup
        let seqPri = q.priority ?? 2;
        for (let k = i; k >= 0 && ctx.radioQueue[k].seqGroup === qSeq; k--) seqPri = ctx.radioQueue[k].priority ?? 2;
        if (seqPri > dropPri) {
          dropPri = seqPri;
          dropSeq = qSeq;
        }
      }
      if (dropSeq == null || dropPri < headPri) break;
      ctx.radioQueue = ctx.radioQueue.filter((q) => q.seqGroup !== dropSeq);
    }
    if (ctx.radioQueue.length + exEntries.length > MAX_RADIO_QUEUE) return;
    let insertAt = 0;
    if (ctx.radioQueue.length > 0 && !ctx.radioQueue[0].id.endsWith('_0')) {
      const headSeq = ctx.radioQueue[0].seqGroup;
      while (insertAt < ctx.radioQueue.length && ctx.radioQueue[insertAt].seqGroup === headSeq) insertAt++;
    }
    while (insertAt < ctx.radioQueue.length) {
      const gSeq = ctx.radioQueue[insertAt].seqGroup;
      const gPri = ctx.radioQueue[insertAt].priority ?? 2;
      if (gPri > headPri) break;
      while (insertAt < ctx.radioQueue.length && ctx.radioQueue[insertAt].seqGroup === gSeq) insertAt++;
    }
    ctx.radioQueue.splice(insertAt, 0, ...exEntries);
  }

  function emitAnnexJExchange(exchange, sourceAc = null, { cueTargetId = null } = {}) {
    if (!ctx.annexJRadioActive() || !exchange?.parts?.length) return;
    const parts = exchange.parts;
    const seqGroup = (ctx.radio.seq = (ctx.radio.seq ?? 0) + 1);
    const snapT = Math.round(ctx.t * 20) / 20;
    const entries = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const txSec = txDurationSec(p.text);
      const clearsLanding = (p.kind === 'tower_landing_clearance' && !/\bcontinue\b/i.test(p.text)) ? 1 : 0;
      const siResult = p.kind === 'tower_si_base' ? 1 : (p.kind === 'tower_si_refused' ? -1 : 0);
      entries.push({
        id: `${seqGroup}_${i}`,
        role: p.role,
        speaker: p.speaker,
        kind: p.kind,
        text: p.text,
        priority: p.priority ?? 2,
        queuedAtT: snapT,
        txSec,
        gapAfterSec: PTT_GAP_SEC,
        seqGroup,
        sourceId: sourceAc?.id ?? '',
        cueTargetId: cueTargetId ?? '',
        clearsLanding,
        siResult,
      });
    }
    if (ctx.vhfQueueActive()) {
      if (entries[0].role === 'pilot') {
        const speaker = entries[0].speaker;
        const simKey = ctx.radio.txRole === 'pilot'
          && Boolean(ctx.radio.txId)
          && ctx.radio.txId !== speaker
          && (snapT - (ctx.radio.lastPilotKeyT ?? -999)) <= VHF_CONTENTION_WINDOW_SEC + 1e-6;
        const distOverlap = Boolean(sourceAc?.pilot?.distracted)
          && (ctx.t + 1e-6 < (ctx.radio.busyUntilT ?? -1))
          && Boolean(ctx.radio.txId)
          && ctx.radio.txId !== speaker;
        if (simKey || distOverlap) {
          ctx.radio.steppedOnCount = (ctx.radio.steppedOnCount ?? 0) + 1;
          const garbleUntilT = Math.max(ctx.radio.busyUntilT ?? -1, Math.round((snapT + VHF_STEPPED_ON_GARBLE_SEC) * 20) / 20);
          const curBusyEnd = Math.max(snapT, ctx.radio.busyUntilT ?? -1);
          ctx.radio.busySec += Math.max(0, garbleUntilT - curBusyEnd);
          ctx.radio.busyUntilT = garbleUntilT;
          ctx.radio.nextTxT = Math.max(ctx.radio.nextTxT ?? -1, Math.round((garbleUntilT + PTT_GAP_SEC) * 20) / 20);
          pushCommsLog({
            t: snapT,
            untilT: garbleUntilT,
            speaker,
            role: 'pilot',
            kind: entries[0].kind,
            text: entries[0].text,
            steppedOn: true,
          });
          const backoffT = computeVhfRetryEarliestT(snapT, speaker, seqGroup, sourceAc);
          for (let i = 0; i < entries.length; i++) entries[i].earliestTxT = backoffT;

          if (simKey && (ctx.radio.lastPilotKeySeqGroup ?? 0) > 0) {
            const garbledSeq = ctx.radio.lastPilotKeySeqGroup;
            const followups = [];
            const remaining = [];
            for (let i = 0; i < ctx.radioQueue.length; i++) {
              if (ctx.radioQueue[i].seqGroup === garbledSeq) followups.push(ctx.radioQueue[i]);
              else remaining.push(ctx.radioQueue[i]);
            }
            if (followups.length > 0 && ctx.radio.lastPilotKind && ctx.radio.lastPilotText) {
              ctx.radioQueue = remaining;
              const retrySeq = (ctx.radio.seq = (ctx.radio.seq ?? 0) + 1);
              const firstAc = ctx.radio.lastPilotSourceId ? (ctx.aircraft.find((ac) => ac.id === ctx.radio.lastPilotSourceId) ?? null) : null;
              const firstBackoffT = computeVhfRetryEarliestT(snapT, ctx.radio.lastPilotKeyId, retrySeq, firstAc);
              const retryEntries = [{
                id: `${retrySeq}_0`,
                role: 'pilot',
                speaker: ctx.radio.lastPilotKeyId,
                kind: ctx.radio.lastPilotKind,
                text: ctx.radio.lastPilotText,
                priority: ctx.radio.lastPilotPriority ?? 2,
                queuedAtT: snapT,
                txSec: txDurationSec(ctx.radio.lastPilotText),
                gapAfterSec: PTT_GAP_SEC,
                seqGroup: retrySeq,
                sourceId: ctx.radio.lastPilotSourceId ?? '',
                cueTargetId: ctx.radio.lastPilotCueTargetId ?? '',
                clearsLanding: 0,
                siResult: 0,
                earliestTxT: firstBackoffT,
              }];
              for (let k = 0; k < followups.length; k++) {
                retryEntries.push({
                  ...followups[k],
                  id: `${retrySeq}_${k + 1}`,
                  seqGroup: retrySeq,
                  queuedAtT: snapT,
                  earliestTxT: firstBackoffT,
                });
              }
              insertExchangePriority(retryEntries);
            }
            ctx.radio.lastPilotKeySeqGroup = 0;
            ctx.radio.lastPilotKind = null;
            ctx.radio.lastPilotText = null;
          }
        }
      }
      insertExchangePriority(entries);
      return;
    }
    while (ctx.radioQueue.length + entries.length > MAX_RADIO_QUEUE) {
      let dropIdx = -1;
      for (let i = ctx.radioQueue.length - 1; i >= 0; i--) {
        if ((ctx.radioQueue[i].priority ?? 2) >= 2) { dropIdx = i; break; }
      }
      if (dropIdx < 0) dropIdx = ctx.radioQueue.length - 1;
      if (dropIdx < 0) break;
      const dropSeq = ctx.radioQueue[dropIdx].seqGroup;
      // Only drop whole unstarted trailing exchanges (never sever an active exchange mid-reply)
      const isHeadActive = ctx.radioQueue.length > 0 && ctx.radioQueue[0].seqGroup === dropSeq && ctx.radioQueue[0].id.endsWith('_0') === false;
      if (isHeadActive) break;
      ctx.radioQueue = ctx.radioQueue.filter((q) => q.seqGroup !== dropSeq);
    }
    if (ctx.radioQueue.length + entries.length > MAX_RADIO_QUEUE) return;
    const isUrgent = (entries[0].priority ?? 2) === 0;
    if (isUrgent && ctx.radioQueue.length > 0) {
      const headSeq = ctx.radioQueue[0].seqGroup;
      const headInFlight = ctx.radioQueue[0].id.endsWith('_0') === false;
      let insertAt = 0;
      if (headInFlight) {
        while (insertAt < ctx.radioQueue.length && ctx.radioQueue[insertAt].seqGroup === headSeq) insertAt++;
      }
      ctx.radioQueue.splice(insertAt, 0, ...entries);
    } else {
      ctx.radioQueue.push(...entries);
    }
  }

  function pruneStaleRadioQueue(snapT) {
    if (!ctx.annexJRadioActive() || ctx.radioQueue.length === 0) return;
    const inFlightSeq = (ctx.radioQueue.length > 0 && !ctx.radioQueue[0].id.endsWith('_0')) ? ctx.radioQueue[0].seqGroup : 0;
    const dropSet = new Set();
    const queueActive = ctx.vhfQueueActive();
    for (let i = 0; i < ctx.radioQueue.length; i++) {
      const q = ctx.radioQueue[i];
      if (!q.id.endsWith('_0') || q.seqGroup === inFlightSeq) continue;
      let drop = false;
      const ac = q.sourceId ? (ctx.aircraft.find((x) => x.id === q.sourceId) ?? null) : null;
      const isGroundTakeoffCall = q.kind === 'pilot_takeoff_ready' || q.kind === 'tower_takeoff_clearance' || q.kind === 'pilot_takeoff_readback';
      if (q.sourceId && (!ac || !ac.active || ac.landed || ac.taxi || (ac.ground && !isGroundTakeoffCall) || (isGroundTakeoffCall && !ac.ground))) {
        drop = true;
      } else if (queueActive) {
        const ttl = (q.priority ?? 2) === 0 ? VHF_QUEUE_URGENT_TTL_SEC : VHF_QUEUE_STALE_TTL_SEC;
        if ((snapT - (q.queuedAtT ?? snapT)) > ttl) drop = true;
      }
      if (!drop && ac) {
        const ph = ac.phase;
        const moveId = ac.flown?.route?.id ?? '';
        const isInitialPflFlyThrough = q.kind === 'pilot_initial'
          && ph === 'go_around'
          && moveId === FLOWN_ID.FLY_THROUGH
          && ctx.radioQueue.some((x) => x.seqGroup === q.seqGroup && x.kind === 'tower_fly_through');
        const isRwyPassExchange = (q.kind === 'tower_landing_clearance' || q.kind === 'pilot_final')
          && ph === 'go_around'
          && (moveId === FLOWN_ID.LOW_APPROACH || moveId === FLOWN_ID.MOVE_OVER)
          && ctx.radioQueue.some((x) => x.seqGroup === q.seqGroup && x.kind === 'tower_landing_clearance' && /cleared low approach/i.test(x.text ?? ''));
        if (q.kind === 'pilot_initial' && ph !== 'initial' && !isInitialPflFlyThrough) {
          drop = true;
        } else if ((q.kind === 'pilot_perch'
          || (q.kind === 'pilot_final' && !isRwyPassExchange)
          || (q.kind === 'tower_landing_clearance' && !isRwyPassExchange && ph !== 'pfl' && !flownOf(ac, 'pfl')))
          && ph !== 'final_turn' && ph !== 'final' && ph !== 'straight_in') {
          drop = true;
        } else if (q.kind === 'pilot_straight_in' && ph !== 'outer_downwind' && ph !== 'straight_in') {
          drop = true;
        } else if (q.kind === 'pilot_downwind' && ph !== 'downwind') {
          drop = true;
        } else if (q.kind === 'pilot_zone_entry' && (Boolean(ac.flown)
          || (Number.isFinite(ac.x) && Number.isFinite(ac.y) && dmeFromThresholdNm(ac.x, ac.y) < 4.5))) {
          drop = true;
        }
      }
      if (drop) dropSet.add(q.seqGroup);
    }
    if (dropSet.size > 0) {
      ctx.radioQueue = ctx.radioQueue.filter((q) => !dropSet.has(q.seqGroup));
    }
  }

  function drainRadioQueue() {
    const snapT = Math.round(ctx.t * 20) / 20;
    pruneStaleRadioQueue(snapT);
    if (!ctx.annexJRadioActive() || ctx.radioQueue.length === 0) return;
    if (ctx.t + 1e-6 < (ctx.radio.nextTxT ?? -1)) return;
    let item = null;
    if (ctx.vhfQueueActive()) {
      const headInFlight = !ctx.radioQueue[0].id.endsWith('_0');
      if (headInFlight) {
        if ((ctx.radioQueue[0].earliestTxT ?? -1) <= snapT + 1e-6) {
          item = ctx.radioQueue.shift();
        }
      } else {
        let bestIdx = -1;
        let bestPri = Infinity;
        for (let i = 0; i < ctx.radioQueue.length; i++) {
          const q = ctx.radioQueue[i];
          if (!q.id.endsWith('_0')) continue;
          if ((q.earliestTxT ?? -1) > snapT + 1e-6) continue;
          const p = q.priority ?? 2;
          if (p < bestPri) {
            bestPri = p;
            bestIdx = i;
            if (p === 0) break;
          }
        }
        if (bestIdx >= 0) {
          if (bestIdx === 0) {
            item = ctx.radioQueue.shift();
          } else {
            const winSeq = ctx.radioQueue[bestIdx].seqGroup;
            const winGroup = [];
            const others = [];
            for (let i = 0; i < ctx.radioQueue.length; i++) {
              if (ctx.radioQueue[i].seqGroup === winSeq) winGroup.push(ctx.radioQueue[i]);
              else others.push(ctx.radioQueue[i]);
            }
            item = winGroup.shift();
            ctx.radioQueue = [...winGroup, ...others];
          }
        }
      }
    } else {
      item = ctx.radioQueue.shift();
    }
    if (!item) return;
    const untilT = Math.round((snapT + item.txSec) * 20) / 20;
    if (ctx.vhfQueueActive() && item.id.endsWith('_0')) {
      const waitSec = Math.max(0, snapT - (item.queuedAtT ?? snapT));
      ctx.radio.queueWaitSumSec = (ctx.radio.queueWaitSumSec ?? 0) + waitSec;
      ctx.radio.queueWaitCount = (ctx.radio.queueWaitCount ?? 0) + 1;
      ctx.radio.maxQueueWaitSec = Math.max(ctx.radio.maxQueueWaitSec ?? 0, waitSec);
    }
    ctx.radio.busyUntilT = untilT;
    ctx.radio.nextTxT = Math.round((untilT + item.gapAfterSec) * 20) / 20;
    ctx.radio.txId = item.speaker;
    ctx.radio.txRole = item.role;
    ctx.radio.txText = item.text;
    ctx.radio.busySec += item.txSec;
    ctx.radio.callCount++;
    if (item.role === 'tower') {
      ctx.radio.towerLastT = snapT;
      if (ctx.vhfQueueActive()) {
        ctx.radio.lastPilotKeySeqGroup = 0;
        ctx.radio.lastPilotKind = null;
        ctx.radio.lastPilotText = null;
      }
    } else if (ctx.vhfQueueActive() && item.role === 'pilot') {
      ctx.radio.lastPilotKeyT = snapT;
      ctx.radio.lastPilotKeyId = item.speaker;
      if (item.id.endsWith('_0')) {
        ctx.radio.lastPilotKeySeqGroup = item.seqGroup;
        ctx.radio.lastPilotKind = item.kind;
        ctx.radio.lastPilotText = item.text;
        ctx.radio.lastPilotPriority = item.priority ?? 2;
        ctx.radio.lastPilotSourceId = item.sourceId ?? '';
        ctx.radio.lastPilotCueTargetId = item.cueTargetId ?? '';
      } else {
        ctx.radio.lastPilotKeySeqGroup = 0;
        ctx.radio.lastPilotKind = null;
        ctx.radio.lastPilotText = null;
      }
    }
    pushCommsLog({
      t: snapT,
      untilT,
      speaker: item.speaker,
      role: item.role,
      kind: item.kind,
      text: item.text,
      steppedOn: false,
    });
    if (item.sourceId) {
      const srcAc = ctx.aircraft.find((ac) => ac.id === item.sourceId);
      if (srcAc && srcAc.active && !srcAc.landed) {
        const sr = groupOf(srcAc, 'radio');
        if (item.kind === 'tower_initial_seq') {
          sr.initSequencedAtT = untilT;
        } else if (item.kind === 'tower_landing_clearance' && item.clearsLanding === 1) {
          sr.landingClearedAtT = untilT;
          // TR-271 (WFO Annex J 1.f Ex 2): single flight clearance also clears #2 so VHF queue never triggers a false uncleared GA.
          if (srcAc.formation?.role === 'lead' && srcAc.formation.partnerId) {
            const partner = ctx.aircraft.find((ac) => ac.id === srcAc.formation.partnerId);
            const isFlightClearance = Boolean(partner?.formation?.coupled)
              || (String(item.text ?? '').startsWith(`${srcAc.id} flight,`) && Boolean(partner?.radio?.break90Called));
            if (partner && partner.active && !partner.landed && isFlightClearance) {
              groupOf(partner, 'radio').landingClearedAtT = untilT;
            }
          }
        } else if (item.kind === 'tower_si_base') {
          sr.siApprovedAtT = untilT;
        } else if (item.kind === 'tower_si_refused') {
          sr.siRefusedAtT = untilT;
        } else if (item.kind === 'tower_pfl_approaching_hk' || item.kind === 'tower_pfl_release') {
          const wasDelayed = Boolean(sr.pflDelayed);
          sr.pflDelayed = 0;
          if (wasDelayed && ctx.vhfQueueActive() && setup.proceduresOnly !== true && flownOf(srcAc, 'pfl') && !srcAc.pfl?.done) {
            startPflFlight(srcAc, ctx.windNow(), {
              settings: ctx.pflSettings(),
              startConfig: srcAc.config,
              fromArea: Boolean(srcAc.area || flownOf(srcAc, 'pfl')?.fromArea),
            });
          }
        }
      }
    }
    if (ctx.oodaPerceptionActive()) {
      if (item.role === 'pilot' && item.sourceId) {
        const srcAc = ctx.aircraft.find((ac) => ac.id === item.sourceId);
        if (srcAc && srcAc.active && !srcAc.landed && !srcAc.taxi && !srcAc.ground && Number.isFinite(srcAc.x) && Number.isFinite(srcAc.y)) {
          const cueRangeFt = (PILOT_SHARED.radioCueRadiusNm ?? 3.0) * FT_PER_NM;
          const cueRangeSq = cueRangeFt * cueRangeFt;
          const tickIndex = Math.round(ctx.steps / DECONFLICT.decideEverySteps);
          const pSeed = ctx.pilotSeedOf();
          const srcHash = srcAc.pilot?.callHash ?? 0;
          for (let j = 0; j < ctx.aircraft.length; j++) {
            const b = ctx.aircraft[j];
            if (!b || b === srcAc || !b.active || b.landed || b.taxi || b.ground || ctx.t < b.startsAt || !b.pilot || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
            const dx = b.x - srcAc.x, dy = b.y - srcAc.y;
            if (dx * dx + dy * dy > cueRangeSq) continue;
            if (!b.pilot.distracted || keyedUniform(pSeed, (b.pilot.callHash ^ srcHash) >>> 0, STREAM_ID.ACQ + 100, tickIndex) < 0.5) {
              stampPilotCue(b, srcAc.id, snapT);
            }
          }
        }
      } else if (item.role === 'tower' && item.cueTargetId && item.sourceId) {
        const srcAc = ctx.aircraft.find((ac) => ac.id === item.sourceId);
        if (srcAc?.pilot) stampPilotCue(srcAc, item.cueTargetId, snapT);
      }
    }
  }

  function syncAnnexJRadioState() {
    const on = ctx.annexJRadioActive();
    if (!on) {
      for (let i = 0; i < ctx.aircraft.length; i++) {
        if (ctx.aircraft[i].radio !== undefined) delete ctx.aircraft[i].radio;
      }
      ctx.radioQueue = [];
      if (!ctx.oodaPerceptionActive()) {
        ctx.radio = { ...NO_RADIO };
        ctx.towerPairLastT = {};
        ctx.commsLog = [];
      }
      return;
    }
    if (!ctx.vhfQueueActive()) {
      for (let i = 0; i < ctx.aircraft.length; i++) {
        const ac = ctx.aircraft[i];
        const r = ac.radio;
        if (!r) continue;
        if (r.pflDelayed) {
          r.pflDelayed = 0;
          r.pflReleaseSent = 0;
          if (ac.active && !ac.landed && flownOf(ac, 'pfl') && !ac.pfl?.done) {
            startPflFlight(ac, ctx.windNow(), {
              settings: ctx.pflSettings(),
              startConfig: ac.config,
              fromArea: Boolean(ac.area || flownOf(ac, 'pfl')?.fromArea),
            });
          }
        }
        r.siLatched = 0;
      }
    }
  }

  /** Rolls and latches final landing intent at the 90° / 3.2 DME Annex J call so spoken intent matches executed landing (TR-263). */
  function rollFinalIntentAtRadioCall(a) {
    if (!ctx.annexJRadioActive()) return;
    if (a.formation?.coupled) {
      groupOf(a, 'landing').intentLocked = true;
      return;
    }
    const wasLocked = Boolean(a.landing?.intentLocked);
    groupOf(a, 'landing').intentLocked = true;
    if (!setup.randomize || wasLocked || a.random?.final || a.landing?.pendingClosed || a.engineFailed || flownOf(a, 'pfl')) return;
    const baseOdds = oddsFor(setup.randomizeSharePct);
    const odds = setup.randomizeOdds ? { ...baseOdds, ...setup.randomizeOdds } : baseOdds;
    const table = ctx.fliesPattern1(a) ? odds.final : odds.grobFinal;
    if (!table) return;
    Object.assign(groupOf(a, 'random'), { final: true, upwind: false, downwind: false });
    const choice = pick(table, rollFor(ctx.seed, a.id, a.random.count = (a.random.count ?? 0) + 1));
    if (choice === 'low_approach') {
      a.random.lowApproach = true;
      a.intent = 'touch_and_go';
    } else {
      a.intent = choice;
    }
  }

  function hasFullStopOn29L(exceptAc) {
    const rwy = ctx.circuitRunway();
    if (!rwy) return null;
    const ux = (rwy.up.x - rwy.th.x) / rwy.len, uy = (rwy.up.y - rwy.th.y) / rwy.len;
    let rwyBusy = false;
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const b = ctx.aircraft[i];
      if (!b || b === exceptAc || !b.active || ctx.t < b.startsAt || isFormationProtectedPair(exceptAc, b, ctx.t)) continue;
      if (b.taxi && b.taxiS < b.taxi.clearS) return 'stop_on';
      if (b.ground) {
        if (b.ground.stage !== 'hold_short') rwyBusy = true;
        continue;
      }
      if (!b.landed && !b.taxi && b.intent === 'full_stop' && Number.isFinite(b.x) && Number.isFinite(b.y) && (b.alt ?? 9999) <= THRESHOLD_DATA_ELEV_FT + 100) {
        const bf = runwayFrameFt(b.x, b.y, rwy.th, ux, uy);
        if (bf.alongFt >= 0 && bf.alongFt <= rwy.len && Math.abs(bf.acrossFt) <= 250) return 'stop_on';
      }
    }
    return rwyBusy ? 'runway_busy' : null;
  }

  /**
   * Computes the upwind along-runway limit for Catch A closed-pattern "Extend" (the owner's ruling, TR-271):
   * aircraft may extend straight ahead all the way to PAT1's wind-built crosswind turn point (~2.25-2.84 NM past departure end)
   * before Tower issues "unable rejoin". Falls back to rwy.len + CLOSED_UNABLE_PAST_DEP_FT if PAT1 is unavailable.
   */
  function closedMaxExtendAlongFt(a) {
    const rwy = ctx.circuitRunway();
    const rwyLen = rwy?.len ?? 7250;
    const fallback = rwyLen + CLOSED_UNABLE_PAST_DEP_FT;
    const pat = ctx.patternFor(a, true) ?? ctx.routeById('PAT1');
    if (!rwy || !pat) return fallback;
    const rp = routePath(pat, ctx.routeOptions());
    const pts = rp?.points;
    if (pts?.length) {
      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        if (pt?.phase === 'crosswind' && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          const along = legOffsetsFt(rwy.th, rwy.up, pt).alongFt;
          if (along > rwyLen + 0.5 * FT_PER_NM) {
            return Math.max(rwyLen + 0.5 * FT_PER_NM, along - 500);
          }
        }
      }
    }
    return fallback;
  }

  /**
   * Fallback straight-ahead upwind hold if a high headwind or custom design would turn crosswind before
   * reaching closedMaxExtendAlongFt while waiting on Catch A closed clearance.
   */
  function startClosedExtendUpwind(a) {
    const rwy = ctx.circuitRunway();
    const pat = ctx.patternFor(a, true);
    if (!rwy || !pat) return;
    const wind = ctx.windNow();
    const perf = perfFor(a.type);
    const patNums = ctx.isAstraPattern(pat) ? astraFor(pat).numbers : harvardFor(pat).numbers;
    const targetAltFt = patNums.patternAltFt ?? PATTERN_ALT_FT;
    const targetKias = ctx.isAstraPattern(pat) ? (patNums.outerKias ?? 180) : CIRCUIT.patternKias;
    const from = ctx.stateOf(a);
    const pilot = makePilot({
      x: from.x, y: from.y, alt: from.alt, ias: from.kias, hdg: from.headingDeg,
      bank: from.bankDeg, climb: from.climbFtps, rollRate: from.rollRateDps, rollAccel: from.rollAccelDps2,
      phase: 'climb', perf, rollLimits: ROUTINE_ROLL,
    }, wind);
    const centre = lineOf(rwy.th, rwy.up);
    const stopAlongFt = closedMaxExtendAlongFt(a) + 2500;
    const { s } = pilot;
    pilot.record();
    const maxSteps = Math.round(90 / PILOT_DT);
    for (let i = 0; i < maxSteps; i++) {
      if (legOffsetsFt(rwy.th, rwy.up, s).alongFt >= stopAlongFt) break;
      const g = gFromBankDeg(s.bank);
      const tasFtps = ktToFtps(pilot.tasKt());
      const maxClimb = Math.max(0, perf?.excessThrustPerWeight ? perf.excessThrustPerWeight(s.ias, s.alt, g) : 0) * tasFtps;
      const climb = Math.min(maxClimb, Math.max(0, (targetAltFt - s.alt) / LEVEL_OFF_SEC));
      const toTarget = (ktToFtps(iasToTasKt(targetKias, s.alt)) - tasFtps) / PILOT_DT;
      const accel = Math.max(Math.min(0, idleDecel(s.ias, s.alt, g, perf)), Math.min(Math.max(0, accelFor(s.ias, s.alt, g, Math.max(0, climb), perf)), toTarget));
      const bank = bankFor(pilot.headingFor(trackForLine(centre, s, HOLD_RADIUS_FT)), s, 30);
      pilot.step(bank, climb, accel);
    }
    pilot.record();
    ctx.beginManoeuvre(a, FLOWN_ID.LOW_APPROACH, 'Extended upwind', pilot.points, {
      then: 'join', joinId: pat.id, phase: 'climb', joinByHeight: true, joinPhases: ['crosswind', 'outer_downwind'],
      sideFt: 0, extendUpwind: true,
    });
    a.command = 'closed_pattern';
  }

  /**
   * Catch A Closed Pattern Tower HITL Gate (TR-263, TR-271): checks unbroken Initial / Fly-Through traffic
   * before clearing closed pull-up; holds straight-ahead upwind ("extend") up to PAT1's wind-built crosswind turn
   * point before issuing "unable rejoin" and continuing crosswind / outer downwind.
   */
  function processClosedPatternGate(a, { toHighKey = false, skipClearedRadio = false } = {}) {
    const rwy = ctx.circuitRunway();
    const alongFt = rwy && Number.isFinite(a.x) && Number.isFinite(a.y)
      ? legOffsetsFt(rwy.th, rwy.up, a).alongFt
      : (rwy?.len ?? 7250);
    const maxExtendAlongFt = closedMaxExtendAlongFt(a);
    const proceduresOnly = setup.proceduresOnly === true;
    const radioId = (a.formation?.coupled && a.formation.role === 'lead') ? `${a.id} flight` : a.id;
    const inSequence = Boolean(a.formation && (a.formation.coupled || (a.formation.splitDone && !a.formation.splitCleared)));
    const { blocked, blocker } = proceduresOnly
      ? { blocked: false, blocker: null }
      : hasUnbrokenInitialTraffic(ctx.aircraft, a.id, ctx.t, (o) => flownOf(o, 'move')?.route?.id ?? null);
    if (!blocked) {
      const wasExtending = Boolean(a.landing?.closedExtending);
      if (!skipClearedRadio || wasExtending) {
        emitAnnexJExchange(
          formatClosedExchange({ id: radioId, decision: wasExtending ? 'cleared_after_extend' : 'cleared', toHighKey, inSequence, proceduresOnly }),
          a,
        );
      }
      if (a.landing) {
        a.landing.pendingClosed = false;
        a.landing.pendingClosedToHighKey = false;
        delete a.landing.closedExtending;
      }
      const r = groupOf(a, 'radio');
      r.closedExtendLogged = 0;
      r.closedCleared = 1;
      if (toHighKey) ctx.startHighKeyClimb(a);
      else ctx.startClosedPattern(a);
      return true;
    }
    if (alongFt < maxExtendAlongFt) {
      const lnd = groupOf(a, 'landing');
      lnd.pendingClosed = true;
      lnd.pendingClosedToHighKey = toHighKey;
      lnd.closedExtending = true;
      const r = groupOf(a, 'radio');
      if (!r.closedExtendLogged) {
        r.closedExtendLogged = 1;
        ctx.radio.closedExtends++;
        emitAnnexJExchange(
          formatClosedExchange({ id: radioId, decision: 'extend', toHighKey, inSequence, proceduresOnly: false }),
          a,
        );
        hotSpotLog?.onTowerDecision?.(ctx.t, a, blocker, {
          decision: 'tower_closed_extend',
          minGapFt: blocker && Number.isFinite(blocker.x) ? Math.round(Math.hypot(a.x - blocker.x, a.y - blocker.y)) : null,
          conflictSource: 'initial_traffic',
        });
      }
      return false;
    }
    if (a.landing) {
      a.landing.pendingClosed = false;
      a.landing.pendingClosedToHighKey = false;
      delete a.landing.closedExtending;
    }
    if (a.radio) a.radio.closedExtendLogged = 0;
    ctx.radio.closedUnables++;
    emitAnnexJExchange(
      formatClosedExchange({ id: radioId, decision: 'unable', toHighKey, inSequence, proceduresOnly: false }),
      a,
    );
    hotSpotLog?.onTowerDecision?.(ctx.t, a, blocker, {
      decision: 'tower_closed_unable',
      minGapFt: blocker && Number.isFinite(blocker.x) ? Math.round(Math.hypot(a.x - blocker.x, a.y - blocker.y)) : null,
      conflictSource: 'initial_traffic',
    });
    if (a.flown?.extendUpwind) ctx.goAroundEnded(a);
    return false;
  }

  /** Verbatim WFO AL 6.2 Annex J CH 3 (310.8 MHz) geometric/phase trigger loop (TR-263). */
  function annexJRadioTick() {
    if (!ctx.annexJRadioActive()) return;
    const rwy = ctx.circuitRunway();
    if (!rwy) return;
    const th = rwy.th, up = rwy.up;
    const ux = (up.x - th.x) / rwy.len, uy = (up.y - th.y) / rwy.len;
    const rwyTrack = compassDegFromVector(ux, uy);
    const leftBase90Track = wrapDeg360(rwyTrack + 90);
    const proceduresOnly = setup.proceduresOnly === true;
    const windMagDeg = trueToMagnetic(setup.windFromDeg ?? 360);
    const windKt = setup.windKt ?? 0;

    const airborne = [];
    for (let i = 0; i < ctx.aircraft.length; i++) {
      const a = ctx.aircraft[i];
      if (a.active && !a.landed && !a.taxi && !a.ground && !a.onGround && ctx.t >= a.startsAt && Number.isFinite(a.x) && Number.isFinite(a.y)) {
        airborne.push(a);
      }
    }
    if (airborne.length === 0) return;
    airborne.sort((p, q) => (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));

    for (let i = 0; i < airborne.length; i++) {
      const a = airborne[i];
      const r = groupOf(a, 'radio');
      const curPhase = a.phase ?? '';
      const prevPhase = r.lastPhase ?? '';
      if (prevPhase && curPhase !== prevPhase && (curPhase === 'climb' || curPhase === 'climb_out' || curPhase === 'crosswind' || curPhase === 'outer_downwind')) {
        resetPerLapRadioFlags(a, { keepClosedGate: Boolean(a.landing?.closedExtending || a.landing?.pendingClosed) });
      }
      if (isCoupledWingman(a) || (a.formation?.role === 'wing' && (a.formation.phase === 'rejoining' || a.formation.phase === 'station_change'))) {
        r.lastPhase = curPhase;
        continue;
      }
      const isFormationLead = Boolean(
        a.formation?.role === 'lead'
        && (a.formation.coupled || a.formation.phase === 'rejoining' || a.formation.phase === 'station_change'),
      );
      const radioId = isFormationLead ? `${a.id} flight` : a.id;
      const formationMode = isFormationLead ? a.formation.mode : null;

      const frame = runwayFrameFt(a.x, a.y, th, ux, uy);
      const dmeNm = dmeFromThresholdNm(a.x, a.y);
      const quad = quadrantFromVector(a.x - th.x, a.y - th.y);
      const trk = a.trackDeg ?? a.headingDeg ?? rwyTrack;
      const hdgOff = Math.abs(wrapDeg180(trk - rwyTrack));
      const route = ctx.routeOf(a);
      const moveId = flownOf(a, 'move')?.route?.id ?? '';
      const pflFlown = flownOf(a, 'pfl');
      const isPfl = Boolean(a.engineFailed || pflFlown);

      if (isPfl) {
        const isFromArea = Boolean(a.area || pflFlown?.fromArea);
        const decStr = String(a.pfl?.decision ?? '');
        if (pflFlown && (a.tag === 'low_key' || a.tag === 'final_key' || r.pflLkCalled || /^(To Final Key|Wide downwind|False Low Key|To threshold|Final)/.test(decStr))) {
          r.pflHkPassed = 1;
        }
        const isPreHighKeyPfl = (o, excludeAc) => {
          if (o === excludeAc) return false;
          const oHk = Boolean(flownOf(o, 'high_key'));
          const oPfl = Boolean(o.engineFailed || flownOf(o, 'pfl') || oHk);
          if (!oPfl) return false;
          if (o.radio?.pflHkPassed || o.tag === 'low_key' || o.tag === 'final_key' || o.radio?.pflLkCalled) return false;
          if (o.radio?.pflDelayed) return false;
          return oHk || o.tag === 'high_key' || dmeFromThresholdNm(o.x, o.y) <= 5.5;
        };
        if (isFromArea && dmeNm > 9.5 && !r.pflAreaCalled) {
          r.pflAreaCalled = 1;
          emitAnnexJExchange(formatPflAreaExchange({ id: a.id, distNm: dmeNm, quad, proceduresOnly }), a);
        } else if (isFromArea && dmeNm >= 5.0 && dmeNm <= 8.0 && !r.pflApprHkCalled && !r.pflHkCalled) {
          r.pflApprHkCalled = 1;
          const otherInside = airborne.some((o) => isPreHighKeyPfl(o, a));
          if (otherInside && ctx.vhfQueueActive() && !proceduresOnly) {
            r.pflDelayed = 1;
            r.pflReleaseSent = 0;
            ctx.radio.pflDelays = (ctx.radio.pflDelays ?? 0) + 1;
          }
          emitAnnexJExchange(formatPflApproachingHkExchange({ id: a.id, delayOutsideFive: otherInside, proceduresOnly }), a);
        } else if (ctx.vhfQueueActive() && !proceduresOnly && r.pflDelayed && !r.pflReleaseSent) {
          const stillInside = airborne.some((o) => isPreHighKeyPfl(o, a));
          if (!stillInside) {
            r.pflReleaseSent = 1;
            emitAnnexJExchange(formatPflReleaseExchange({ id: a.id, proceduresOnly: false }), a);
          }
        }
        if (pflFlown && !r.pflDelayed && !r.pflHkCalled && !r.pflSimCalled && (a.tag === 'high_key' || /^(To Low Key|Orbit at High Key|False High Key|To wide Low Key)/.test(decStr))) {
          r.pflHkCalled = 1;
          emitAnnexJExchange(formatPflHighKeyExchange({ id: a.id, proceduresOnly }), a);
        } else if (pflFlown && !r.pflOrbitCalled && /^Orbit at High Key/i.test(decStr) && (a.alt ?? 0) >= 5900) {
          r.pflOrbitCalled = 1;
          emitAnnexJExchange(formatPflOrbitExchange({ id: a.id, proceduresOnly }), a);
        } else if (pflFlown && !r.pflLkCalled && (a.tag === 'low_key' || /^(To Final Key|Wide downwind|False Low Key)/.test(decStr))) {
          r.pflLkCalled = 1;
          r.pflHkPassed = 1;
          const { sequence, trafficLoc } = computeInitialSequence(ctx.aircraft, a, ctx.t);
          emitAnnexJExchange(formatPflLowKeyExchange({ id: a.id, sequence, trafficLoc, proceduresOnly }), a);
        } else if (pflFlown && !r.pflFkCalled && (a.tag === 'final_key' || /^(To threshold|Final)/.test(decStr))) {
          r.pflFkCalled = 1;
          r.pflHkPassed = 1;
          const isPracticePfl = Boolean(pflFlown.practice);
          const rwyState = (isPracticePfl && !proceduresOnly) ? hasFullStopOn29L(a) : null;
          const clearance = rwyState === 'stop_on' ? 'stop_on' : (rwyState ? 'busy' : 'normal');
          if (clearance === 'stop_on' || clearance === 'busy') r.continueIssued = 1;
          emitAnnexJExchange(formatPflFinalKeyExchange({
            id: a.id,
            intent: a.intent === 'full_stop' ? 'full_stop' : 'touch_and_go',
            clearance,
            windFromMagDeg: windMagDeg,
            windKt,
            proceduresOnly,
          }), a);
        } else if (pflFlown && Boolean(pflFlown.practice) && !proceduresOnly && r.continueIssued && !r.clearanceFollowupSent
          && (a.alt ?? 9999) > THRESHOLD_DATA_ELEV_FT + 180 && !hasFullStopOn29L(a)) {
          r.clearanceFollowupSent = 1;
          r.continueIssued = 0;
          emitAnnexJExchange(formatLandingClearanceFollowupExchange({
            id: a.id,
            intent: a.intent === 'full_stop' ? 'full_stop' : 'touch_and_go',
            clearance: 'normal',
            windFromMagDeg: windMagDeg,
            windKt,
            proceduresOnly: false,
          }), a);
        }
        r.lastPhase = curPhase;
        continue;
      }

      if (!flownOf(a, 'high_key')) {
        // 0. Latched Grob Straight-In clearance resolution (TR-264)
        if (ctx.vhfQueueActive() && !proceduresOnly && r.siLatched) {
          if (r.siRefusedAtT > 0 && ctx.t >= r.siRefusedAtT) {
            r.siLatched = 0;
            r.siRefusedAtT = 0;
            r.siPendingApproved = 0;
          } else if (r.siApprovedAtT > 0 && ctx.t >= r.siApprovedAtT) {
            r.siLatched = 0;
            r.siApprovedAtT = 0;
            r.siPendingApproved = 0;
            const pat = ctx.patternFor(a);
            const si = pat ? ctx.astraStraightInOf(pat) : null;
            if (ctx.isAstraPattern(pat) && si && a.routeId === pat.id && curPhase === 'outer_downwind' && !a.flown && !a.sideStep && !a.spacing?.deconflict) {
              const thP = pat.points[ASTRA_POINT.threshold], depP = pat.points[ASTRA_POINT.departureEnd];
              const lenP = thP && depP ? Math.hypot(depP.x - thP.x, depP.y - thP.y) : 0;
              const alongP = thP && depP ? legOffsetsFt(thP, depP, a).alongFt : NaN;
              const gatePt = si.points?.find((p) => p?.label === 'Entry Gate');
              const gateAlongP = thP && depP && gatePt ? legOffsetsFt(thP, depP, gatePt).alongFt : -Infinity;
              if (Number.isFinite(alongP) && alongP <= lenP + 500 && alongP >= lenP - RANDOM.downwindWindowFt - 1500 && alongP > gateAlongP + 1000) {
                const design = astraFor(pat);
                const flight = buildAstraStraightIn(design.points, ctx.stateOf(a), ctx.windNow(), design.numbers, si);
                if (flight?.length) {
                  ctx.beginManoeuvre(a, FLOWN_ID.STRAIGHT_IN, 'Straight-in', flight, { then: 'join', joinId: si.id, phase: 'straight_in' });
                  r.lastPhase = a.phase ?? curPhase;
                  continue;
                }
              }
            }
          }
        }

        // 0b. WFO:S2.406 High-Speed 10 NM GULAP & GULAP Closed 10 DME initial contact (TR-271)
        const isGulapFlight = formationMode === 'gulap' || formationMode === 'gulap_closed';
        if (isGulapFlight && !a.formation?.gulapBrokeOff && !a.formation?.gulap10Called && dmeNm >= 6.5) {
          a.formation.gulap10Called = true;
          r.zoneCalled = 1;
          emitAnnexJExchange(formatGulap10DmeExchange({
            id: radioId,
            closed: formationMode === 'gulap_closed',
            distNm: dmeNm,
            proceduresOnly,
          }), a);
        }

        // 1. Control Zone Entry (1.e, WFO:S2.304 para 3): ENT1, ENT2, or Astra OHB/SI rejoins >= 5 NM
        const isZoneEntryRoute = Boolean(
          route && route.id !== 'ENT_GULAP' && (route.id === 'ENT1' || route.id === 'ENT2' || route.kind === 'entry'
            || (typeof route.id === 'string' && (route.id.endsWith(':OHB') || route.id.endsWith(':SI')))),
        );
        if (!r.zoneCalled && !a.flown && isZoneEntryRoute && dmeNm >= 5.0) {
          r.zoneCalled = 1;
          const entryType = (ctx.isStraightIn(route) || Boolean(route.id?.endsWith?.(':SI'))) ? 'straight-in' : 'overhead break';
          emitAnnexJExchange(formatZoneEntryExchange({
            id: radioId,
            distNm: dmeNm,
            quad,
            type: entryType,
            formationCount: isFormationLead ? 2 : 1,
            proceduresOnly,
          }), a);
        }

        // 2. Overhead Break Initial (1.f) at published 2.2 NM & lined up (WFO AL 6.2 Annex C pp. C-1-C-2, SMM 4.17 para 38)
        if (!r.initCalled && curPhase === 'initial' && moveId !== FLOWN_ID.FLY_THROUGH
          && frame.alongFt >= -INITIAL_CALL_OUTER_NM * FT_PER_NM && frame.alongFt <= rwy.len
          && Math.abs(frame.acrossFt) <= 500 && hdgOff <= 15) {
          r.initCalled = 1;
          const pflCheck = !proceduresOnly
            ? hasPflInsideHighKey(ctx.aircraft, a.id, ctx.t, (o) => flownOf(o, 'pfl'))
            : { active: false, pfl: null };
          if (pflCheck.active) {
            ctx.startFlyThrough(a, { towerOrdered: true, skipRadio: true });
            ctx.setDeconflictTag(a, {
              move: 'fly_through',
              layer: 'tower',
              rule: 'tower fly-through for PFL inside High Key',
              with: pflCheck.pfl?.id ?? null,
            });
            groupOf(a, 'radio').initCalled = 1;
            emitAnnexJExchange(formatInitialPflFlyThroughExchange({
              id: radioId,
              fullStop: a.intent === 'full_stop',
              proceduresOnly: false,
            }), a);
            hotSpotLog?.onTowerDecision?.(ctx.t, a, pflCheck.pfl, {
              decision: 'tower_fly_through',
              minGapFt: pflCheck.pfl && Number.isFinite(pflCheck.pfl.x) && Number.isFinite(pflCheck.pfl.y)
                ? Math.round(Math.hypot(a.x - pflCheck.pfl.x, a.y - pflCheck.pfl.y))
                : null,
              conflictSource: 'pfl_inside_high_key',
            });
            r.lastPhase = a.phase ?? curPhase;
            continue;
          }
          // WFO:S2.406 para 4: cleared centerline GULAP Closed inside 5.2 NM holds midfield zoom priority -> OHB Initial flies through.
          const clearedGulapClosed = !proceduresOnly
            ? airborne.find((o) => o !== a
              && o.formation?.coupled && o.formation.role === 'lead'
              && o.formation.mode === 'gulap_closed'
              && o.formation.gulapCleared && !o.formation.gulapBrokeOff && !o.formation.gulapOffsetSideFt && !o.formation.splitDone
              && dmeFromThresholdNm(o.x, o.y) <= 5.2)
            : null;
          if (clearedGulapClosed) {
            ctx.startFlyThrough(a, { towerOrdered: true, skipRadio: true });
            ctx.setDeconflictTag(a, {
              move: 'fly_through',
              layer: 'tower',
              rule: 'tower fly-through for cleared GULAP Closed',
              with: clearedGulapClosed.id,
            });
            groupOf(a, 'radio').initCalled = 1;
            emitAnnexJExchange(formatInitialGulapFlyThroughExchange({
              id: radioId,
              fullStop: a.intent === 'full_stop',
              proceduresOnly: false,
            }), a);
            hotSpotLog?.onTowerDecision?.(ctx.t, a, clearedGulapClosed, {
              decision: 'tower_fly_through',
              minGapFt: Number.isFinite(clearedGulapClosed.x) && Number.isFinite(clearedGulapClosed.y)
                ? Math.round(Math.hypot(a.x - clearedGulapClosed.x, a.y - clearedGulapClosed.y))
                : null,
              conflictSource: 'gulap_closed_priority',
            });
            r.lastPhase = a.phase ?? curPhase;
            continue;
          }
          const { sequence, trafficLoc } = computeInitialSequence(ctx.aircraft, a, ctx.t);
          emitAnnexJExchange(formatInitialExchange({
            id: radioId,
            fullStop: a.intent === 'full_stop',
            sequence,
            trafficLoc,
            proceduresOnly,
          }), a);
        }

        // 2b. Unsequenced Initial -> automatic Fly-Through before Break (WFO:S2.401 para 9 Note 2, TR-264)
        if (ctx.vhfQueueActive() && !proceduresOnly && r.initCalled && !r.unseqFlyThroughDone
          && curPhase === 'initial' && !a.sideStep
          && (moveId === '' || moveId === FLOWN_ID.ASTRA_OVERHEAD)
          && !(r.initSequencedAtT > 0 && ctx.t >= r.initSequencedAtT)) {
          const fp = ctx.patternFor(a);
          const built = fp ? (ctx.fliesPattern1(a) ? ctx.pattern1BuildOf(fp) : ctx.astraOuterOf(fp)) : null;
          const breakAlongFt = built?.breakAlongFt;
          if (Number.isFinite(breakAlongFt) && frame.alongFt >= breakAlongFt - VHF_UNSEQ_BREAK_LEAD_FT && frame.acrossFt <= 1500 && hdgOff <= 40) {
            r.unseqFlyThroughDone = 1;
            ctx.radio.unseqFlyThroughs = (ctx.radio.unseqFlyThroughs ?? 0) + 1;
            hotSpotLog?.onVhfAbort?.(ctx.t, a, {
              kind: 'vhf_unseq_fly_through',
              rule: 'unsequenced initial within 200 ft of break (WFO:S2.401 para 9 Note 2)',
            });
            ctx.startFlyThrough(a, { towerOrdered: false });
            r.lastPhase = a.phase ?? curPhase;
            continue;
          }
        }

        // 3. Closed Downwind (1.g.(4); WFO S2.304 para 3 / TR-272: split formation calls once under "<Callsign> flight")
        if (!r.dwCalled && r.wasClosed && curPhase === 'downwind' && frame.alongFt <= rwy.len * 0.5) {
          r.dwCalled = 1;
          r.wasClosed = 0;
          const dwPartner = (a.formation?.role === 'lead' && !a.formation.coupled && a.formation.splitDone)
            ? (() => {
              const p = ctx.formationPartner(a);
              return (p && p.active && !p.landed && !p.taxi && !p.ground) ? p : null;
            })()
            : null;
          if (dwPartner) {
            const wr = groupOf(dwPartner, 'radio');
            wr.dwCalled = 1;
            wr.wasClosed = 0;
          }
          const { sequence, trafficLoc } = computeInitialSequence(ctx.aircraft, a, ctx.t);
          emitAnnexJExchange(formatClosedDownwindExchange({
            id: dwPartner ? `${a.id} flight` : radioId,
            fullStop: a.intent === 'full_stop',
            sequence,
            trafficLoc,
            proceduresOnly,
          }), a);
        }

        // 4. Final Turn 90° (1.f.(4) & 1.f Ex 2) + 90° intent-latch + all-lap post-split flight clearance with individual readbacks (TR-272)
        const postSplitWing = (!isFormationLead
          && a.formation?.role === 'lead'
          && !a.formation.coupled
          && a.formation.splitDone
          && !a.formation.flight90Done
          && (a.formation.mode === 'ohb_stream' || a.formation.mode === 'gulap_closed'))
          ? (() => {
            const p = ctx.formationPartner(a);
            if (!p || !p.active || p.landed || p.taxi || p.ground || p.engineFailed || flownOf(p, 'pfl')) return null;
            if (p.radio?.break90Called || p.formation?.flight90Done) return null;
            if (p.phase !== 'downwind' && p.phase !== 'final_turn' && p.phase !== 'closed_pattern') return null;
            return p;
          })()
          : null;
        if (!r.break90Called && curPhase === 'final_turn') {
          const baseOff = Math.abs(wrapDeg180(trk - leftBase90Track));
          if (baseOff <= 18 || hdgOff < 95) {
            r.break90Called = 1;
            rollFinalIntentAtRadioCall(a);
            const isLow = Boolean(a.random?.lowApproach);
            const rwyState = hasFullStopOn29L(a);
            const clearance = isLow
              ? (rwyState === 'stop_on' ? 'low_approach' : 'planned_low_approach')
              : (rwyState === 'stop_on' ? 'stop_on' : rwyState ? 'busy' : 'normal');
            if (clearance === 'stop_on' || clearance === 'busy') r.continueIssued = 1;
            if (postSplitWing) {
              a.formation.flight90Done = true;
              if (postSplitWing.formation) postSplitWing.formation.flight90Done = true;
              const wr = groupOf(postSplitWing, 'radio');
              wr.break90Called = 1;
              if (clearance === 'stop_on' || clearance === 'busy') wr.continueIssued = 1;
              postSplitWing.intent = a.intent;
              groupOf(postSplitWing, 'landing').intentLocked = true;
            }
            emitAnnexJExchange(formatFinalTurn90Exchange({
              id: postSplitWing ? `${a.id} flight` : radioId,
              intent: a.intent === 'full_stop' ? 'full_stop' : 'touch_and_go',
              lowApproach: isLow,
              clearance,
              leadReadbackId: postSplitWing ? a.id : null,
              wingReadbackId: postSplitWing ? postSplitWing.id : null,
              windFromMagDeg: windMagDeg,
              windKt,
              proceduresOnly,
            }), a);
          }
        }

        // 5. Straight-In Base / 45° (1.h.(1)) for entry routes (ENT2 / PAT_ASTRA:SI)
        const isSiEntry = Boolean(route && (route.id === 'ENT2' || (typeof route.id === 'string' && route.id.endsWith(':SI'))));
        if (!r.siBaseCalled && !a.flown && isSiEntry && frame.acrossFt > 1500 && dmeNm <= 6.2) {
          r.siBaseCalled = 1;
          emitAnnexJExchange(formatStraightInBaseExchange({
            id: radioId,
            fullStop: a.intent === 'full_stop',
            approved: true,
            proceduresOnly,
          }), a);
        }

        // 6. High-Speed 5 DME GULAP clearance (WFO:S2.406 paras 3-4), Straight-In 3 DME Final (1.h.(4)), & SI Wing Landing ("six green", J-6)
        const isWingLandingFlight = formationMode === 'si_wing_landing';
        if (isGulapFlight && !a.formation?.gulapBrokeOff && !a.formation?.gulap5Called
          && linedUp(frame.acrossFt, hdgOff, { maxAcrossFt: 1500, maxOffDeg: 35 })
          && frame.alongFt >= -5.3 * FT_PER_NM && frame.alongFt <= -1.5 * FT_PER_NM) {
          a.formation.gulap5Called = true;
          a.formation.gulapCleared = true;
          r.si3DmeCalled = 1;
          let gClearance = 'centerline';
          let gReason = null;
          let gSideFt = 0;
          if (!proceduresOnly) {
            let blocker = null;
            let rightLaneBusy = false;
            let leftLaneBusy = false;
            for (let j = 0; j < ctx.aircraft.length; j++) {
              const o = ctx.aircraft[j];
              if (!o || o === a || !o.active || o.landed || ctx.t < o.startsAt || isFormationProtectedPair(a, o, ctx.t)) continue;
              if (o.taxi && o.taxiS < o.taxi.clearS) {
                blocker = blocker ?? o;
                continue;
              }
              if (o.ground && o.ground.stage !== 'hold_short') {
                blocker = blocker ?? o;
                continue;
              }
              if (!Number.isFinite(o.x) || !Number.isFinite(o.y) || (o.alt ?? 9999) > 2500) continue;
              // TR-284 G-04: use signed crossFt (legOffsetsFt) and scan out to -5.0 NM so both right (+897) and left (-897) lanes are checked accurately.
              const of = legOffsetsFt(th, up, o);
              if (of.alongFt >= -5.0 * FT_PER_NM && of.alongFt <= rwy.len) {
                if (Math.abs(of.crossFt) < 500) blocker = blocker ?? o;
                else if (of.crossFt >= 500 && of.crossFt <= EVADE.moveOverFt + 450) rightLaneBusy = true;
                else if (of.crossFt <= -500 && of.crossFt >= -(EVADE.moveOverFt + 450)) leftLaneBusy = true;
              }
            }
            if (blocker) {
              if (!rightLaneBusy) { gClearance = 'move_over'; gSideFt = EVADE.moveOverFt; }
              else if (!leftLaneBusy) { gClearance = 'left_of_left'; gSideFt = -EVADE.moveOverFt; }
              gReason = (blocker.taxi && blocker.taxiS < blocker.taxi.clearS) ? 'stop on' : 'traffic on final';
            }
          }
          a.formation.gulapOffsetSideFt = gSideFt;
          emitAnnexJExchange(formatGulap5DmeExchange({
            id: radioId,
            closed: formationMode === 'gulap_closed' && gSideFt === 0,
            clearance: gClearance,
            trafficReason: gReason,
            windFromMagDeg: windMagDeg,
            windKt,
            proceduresOnly,
          }), a);
        }
        const siWindowReady = !isGulapFlight && (isWingLandingFlight
          ? ((curPhase === 'final' || curPhase === 'straight_in')
            && (ctx.isStraightIn(route) || moveId === FLOWN_ID.STRAIGHT_IN || ctx.onSiPattern(a))
            && linedUp(frame.acrossFt, hdgOff, { maxAcrossFt: 1500, maxOffDeg: 30 })
            && frame.alongFt >= -3.2 * FT_PER_NM && frame.alongFt <= -0.35 * FT_PER_NM)
          : ((curPhase === 'final' || curPhase === 'straight_in')
            && (ctx.isStraightIn(route) || moveId === FLOWN_ID.STRAIGHT_IN || ctx.onSiPattern(a))
            && linedUp(frame.acrossFt, hdgOff, { maxAcrossFt: 1500, maxOffDeg: 30 })
            && frame.alongFt >= -3.2 * FT_PER_NM && frame.alongFt <= -2.5 * FT_PER_NM));
        if (!r.si3DmeCalled && !r.break90Called && siWindowReady) {
          r.si3DmeCalled = 1;
          rollFinalIntentAtRadioCall(a);
          const xwindExceeded = isWingLandingFlight && isWingLandingXwindExceeded(setup.windFromDeg ?? 360, windKt, rwyTrack);
          if (isWingLandingFlight && a.formation) {
            a.formation.xwindLowApproach = xwindExceeded;
            const wingP = ctx.formationPartner(a);
            if (wingP?.formation) wingP.formation.xwindLowApproach = xwindExceeded;
          }
          const isLow = Boolean(a.random?.lowApproach) || xwindExceeded;
          // TR-272 (the owner ruling): SI Wing Landings support both full_stop and touch_and_go intents.
          const intentVal = a.intent === 'full_stop' ? 'full_stop' : 'touch_and_go';
          const pflCheck = !proceduresOnly
            ? hasPflInsideHighKey(ctx.aircraft, a.id, ctx.t, (o) => flownOf(o, 'pfl'))
            : { active: false, pfl: null };
          if (pflCheck.active && willStraightInConflictWithPfl(a, pflCheck.pfl, rwy) && !r.rwyBusyClearanceSent) {
            const lane = ctx.pickApproachMoveOverLane(a, null, setup.conflictLimits ?? DEFAULT_CONFLICT_LIMITS);
            if (!lane?.alreadyActive) {
              r.si3DmeCalled = 1;
              r.rwyBusyClearanceSent = 1;
              r.continueIssued = 0;
              if (lane) {
                const isLeft = lane.sideFt < 0;
                purgeQueuedExchangesFor(a.id);
                ctx.startMoveOver(a, lane.sideFt, { levelAltFt: lane.levelAltFt, holdKias: lane.holdKias, gulapClean: lane.gulapClean });
                ctx.setDeconflictTag(a, {
                  move: isLeft ? 'move_over_left' : 'move_over',
                  layer: 'tower',
                  rule: isLeft ? 'tower move over left of left (PFL traffic)' : 'tower move over between runways (PFL traffic)',
                  with: pflCheck.pfl.id,
                });
                emitAnnexJExchange(formatStraightIn3DmeExchange({
                  id: radioId,
                  intent: intentVal,
                  lowApproach: true,
                  clearance: isLeft ? 'left_of_left' : 'move_over',
                  gearPhrase: isWingLandingFlight ? 'six green' : 'three green',
                  trafficReason: 'PFL traffic',
                  windFromMagDeg: windMagDeg,
                  windKt,
                  proceduresOnly: false,
                }), a);
                hotSpotLog?.onTowerDecision?.(ctx.t, a, pflCheck.pfl, {
                  decision: isLeft ? 'tower_left_of_left' : 'tower_move_over',
                  minGapFt: Number.isFinite(pflCheck.pfl.x) && Number.isFinite(pflCheck.pfl.y)
                    ? Math.round(Math.hypot(a.x - pflCheck.pfl.x, a.y - pflCheck.pfl.y))
                    : null,
                  conflictSource: 'pfl_straight_in',
                });
              } else {
                ctx.startGoAround(a);
                const ev = { id: a.id, move: 'go_around', layer: 'tower', rule: 'tower go-around (PFL traffic, move-over lanes busy)', with: pflCheck.pfl.id };
                ctx.setDeconflictTag(a, ev);
                if (hotSpotLog) hotSpotLog.onDeconflict(ctx.t, a, pflCheck.pfl, ev);
              }
            }
            r.lastPhase = a.phase ?? curPhase;
            continue;
          }
          const rwyState = hasFullStopOn29L(a);
          const clearance = isLow
            ? (rwyState === 'stop_on' ? 'low_approach' : 'planned_low_approach')
            : (rwyState === 'stop_on' ? 'stop_on' : rwyState ? 'busy' : 'normal');
          if (clearance === 'stop_on' || clearance === 'busy') r.continueIssued = 1;
          emitAnnexJExchange(formatStraightIn3DmeExchange({
            id: radioId,
            intent: intentVal,
            lowApproach: isLow,
            clearance,
            gearPhrase: isWingLandingFlight ? 'six green' : 'three green',
            windFromMagDeg: windMagDeg,
            windKt,
            proceduresOnly,
          }), a);
        }

        // 7. Mid-final SI PFL move-over, live follow-up clearance (after "continue with the gear"), & mandatory uncleared go-around gate <= 1,500 ft
        if (!proceduresOnly && (curPhase === 'final_turn' || curPhase === 'final' || curPhase === 'straight_in')
          && moveId !== FLOWN_ID.GO_AROUND && moveId !== FLOWN_ID.LOW_APPROACH && moveId !== FLOWN_ID.MOVE_OVER
          && moveId !== FLOWN_ID.MOVE_OVER_BREAK && moveId !== FLOWN_ID.BREAKOUT && moveId !== FLOWN_ID.FLY_THROUGH) {
          const isSiApproach = !isGulapFlight
            && (curPhase === 'final' || curPhase === 'straight_in')
            && (ctx.isStraightIn(route) || moveId === FLOWN_ID.STRAIGHT_IN || ctx.onSiPattern(a));
          if (isSiApproach && !r.rwyBusyClearanceSent) {
            const pflCheck = hasPflInsideHighKey(ctx.aircraft, a.id, ctx.t, (o) => flownOf(o, 'pfl'));
            if (pflCheck.active && willStraightInConflictWithPfl(a, pflCheck.pfl, rwy)) {
              const lane = ctx.pickApproachMoveOverLane(a, null, setup.conflictLimits ?? DEFAULT_CONFLICT_LIMITS);
              if (!lane?.alreadyActive) {
                r.rwyBusyClearanceSent = 1;
                r.continueIssued = 0;
                if (lane) {
                  const isLeft = lane.sideFt < 0;
                  purgeQueuedExchangesFor(a.id);
                  ctx.startMoveOver(a, lane.sideFt, { levelAltFt: lane.levelAltFt, holdKias: lane.holdKias, gulapClean: lane.gulapClean });
                  ctx.setDeconflictTag(a, {
                    move: isLeft ? 'move_over_left' : 'move_over',
                    layer: 'tower',
                    rule: isLeft ? 'tower move over left of left (PFL traffic)' : 'tower move over between runways (PFL traffic)',
                    with: pflCheck.pfl.id,
                  });
                  emitAnnexJExchange(formatLandingClearanceFollowupExchange({
                    id: radioId,
                    lowApproach: true,
                    clearance: isLeft ? 'left_of_left' : 'move_over',
                    gearPhrase: isWingLandingFlight ? 'six green' : 'three green',
                    trafficReason: 'PFL traffic',
                    windFromMagDeg: windMagDeg,
                    windKt,
                    proceduresOnly: false,
                  }), a);
                  hotSpotLog?.onTowerDecision?.(ctx.t, a, pflCheck.pfl, {
                    decision: isLeft ? 'tower_left_of_left' : 'tower_move_over',
                    minGapFt: Number.isFinite(pflCheck.pfl.x) && Number.isFinite(pflCheck.pfl.y)
                      ? Math.round(Math.hypot(a.x - pflCheck.pfl.x, a.y - pflCheck.pfl.y))
                      : null,
                    conflictSource: 'pfl_straight_in',
                  });
                } else {
                  ctx.startGoAround(a);
                  const ev = { id: a.id, move: 'go_around', layer: 'tower', rule: 'tower go-around (PFL traffic, move-over lanes busy)', with: pflCheck.pfl.id };
                  ctx.setDeconflictTag(a, ev);
                  if (hotSpotLog) hotSpotLog.onDeconflict(ctx.t, a, pflCheck.pfl, ev);
                }
              }
              r.lastPhase = a.phase ?? curPhase;
              continue;
            }
          }
          const clearedFinal = r.landingClearedAtT > 0 && ctx.t >= r.landingClearedAtT;
          if (!clearedFinal && r.continueIssued && !r.clearanceFollowupSent
            && frame.alongFt <= -200 && !hasFullStopOn29L(a)) {
            r.clearanceFollowupSent = 1;
            r.continueIssued = 0;
            const followupPartner = (!isFormationLead && a.formation?.role === 'lead' && !a.formation.coupled && a.formation.splitDone)
              ? (() => {
                const p = ctx.formationPartner(a);
                return (p && p.active && !p.landed && p.radio?.continueIssued) ? p : null;
              })()
              : null;
            if (followupPartner) {
              groupOf(followupPartner, 'radio').clearanceFollowupSent = 1;
              groupOf(followupPartner, 'radio').continueIssued = 0;
            }
            const isLow = Boolean(a.random?.lowApproach) || Boolean(isWingLandingFlight && a.formation?.xwindLowApproach);
            emitAnnexJExchange(formatLandingClearanceFollowupExchange({
              id: followupPartner ? `${a.id} flight` : radioId,
              intent: a.intent === 'full_stop' ? 'full_stop' : 'touch_and_go',
              lowApproach: isLow,
              clearance: isLow ? 'planned_low_approach' : 'normal',
              gearPhrase: isWingLandingFlight ? 'six green' : 'three green',
              leadReadbackId: followupPartner ? a.id : null,
              wingReadbackId: followupPartner ? followupPartner.id : null,
              windFromMagDeg: windMagDeg,
              windKt,
              proceduresOnly: false,
            }), a);
          } else if (ctx.vhfQueueActive() && (curPhase === 'final' || curPhase === 'straight_in')
            && !clearedFinal && (r.break90Called || r.si3DmeCalled) && !r.unclearedGoAroundDone
            && !(r.continueIssued && hasFullStopOn29L(a))
            && frame.alongFt >= -VHF_UNCLEARED_FINAL_GA_FT && frame.alongFt <= 0
            && linedUp(frame.acrossFt, hdgOff, { maxAcrossFt: 1500, maxOffDeg: 45 })) {
            r.unclearedGoAroundDone = 1;
            ctx.radio.unclearedGoArounds = (ctx.radio.unclearedGoArounds ?? 0) + 1;
            hotSpotLog?.onVhfAbort?.(ctx.t, a, {
              kind: 'vhf_uncleared_go_around',
              rule: 'uncleared non-PFL final inside 1,500 ft of 29L threshold',
            });
            ctx.startGoAround(a);
            r.lastPhase = a.phase ?? curPhase;
            continue;
          }
        }
      }

      r.lastPhase = curPhase;
    }
  }

  return {
    pushCommsLog, resetPerLapRadioFlags, resetPflRadioFlags, computeVhfRetryEarliestT,
    purgeQueuedExchangesFor, insertExchangePriority, emitAnnexJExchange, pruneStaleRadioQueue,
    drainRadioQueue, syncAnnexJRadioState, rollFinalIntentAtRadioCall, hasFullStopOn29L,
    closedMaxExtendAlongFt, startClosedExtendUpwind, processClosedPatternGate, annexJRadioTick,
  };
}
