// Top-N Stacked Cluster Cards, Inline Event Inspector, and Bottom-Center Live Replay HUD Pill controller.
// Split from hotspot-panel.js (Step 5k.2, PR 2B). Zero module-level mutable DOM state; safe h()/clear()/textContent only.

import { h, clear } from '../../ui-kit/dom.js';
import { wireRadioGroup } from '../../ui-kit/tabs.js';
import { buildReplaySpec, createReplayController, replaySnapshotKey } from './hotspot-replay.js';
import { REPLAY_VIEWS } from './hotspot-schema.js';
import {
  fmtInt,
  fmtRate,
  fmtClock,
  safeKindLabel,
  formatWindLabel,
  formatTowerLabel,
  formatTempTagLabel,
  formatErrorLabel,
  formatPilotProfileLabel,
  tierInfoFor,
  plainErrorText,
  resolveReplayCamera,
} from './hotspot-panel-format.js';

/**
 * Creates the Encounter Detail builder, Top-N tab renderer, Replay progress bar, and Live Replay HUD Pill.
 * Owns per-instance `replayCtrl`, `replayRunning`, and `activeReplay` state and disposes cleanly.
 */
export function createReplayAndTopNController({
  state,
  panelTopN,
  isDisposed,
  hasDataWorker,
  workerRequest,
  datasetDesignsByRunId,
  hasValidShelfPair,
  getActiveDesigns,
  activeSliceClusters,
  setError,
  notify,
  syncVisibility,
  pushOverlayState,
  clearVertExpandedForReplay,
  renderVerticalPocketCard,
  setRightMode,
  setOverlayVisible,
  ensure2dView,
  pauseClock,
  onApplyReplay,
  onSwitchReplayView,
  onSeekReplay,
  onRestoreNormal,
}) {
  const replayCtrl = createReplayController();
  let replayRunning = false;
  let activeReplay = null;
  // { label, shortSummary, dotColor, viewMode, tTriggerSec, tCpaSec, startSimT, cpaJumpSec, currentSimT, source, verification, idA, idB }

  // ---- Persistent Replay Progress Bar (mounted inside Top-N or Vert Pocket) ----
  const replayProgLabel = h('span', { class: 'hs-mono hs-prog-label' }, 'Fast-forwarding\u2026');
  const btnCancelReplay = h('button', { type: 'button', class: 'hs-btn hs-btn-danger hs-btn-xs' }, 'Cancel');
  const replayProgFill = h('div', { class: 'hs-prog-fill' });
  const replayProgTrack = h(
    'div',
    { class: 'hs-prog-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0', 'aria-label': 'Replay fast-forward progress' },
    replayProgFill,
  );
  const replayProgBox = h(
    'div',
    { class: 'hs-replay-progress', hidden: true },
    h('div', { class: 'hs-prog-head' }, replayProgLabel, btnCancelReplay),
    replayProgTrack,
  );

  // ---- Surface 4: Bottom-Center Single-Row Live Replay HUD Pill ----------
  const replayDotEl = h('span', { class: 'hs-replay-dot', 'aria-hidden': 'true' });
  const replayBannerLabel = h('span', { class: 'hs-replay-label' }, 'Replay');
  const replayCpaBadge = h('span', { class: 'hs-replay-cpa hs-mono' }, 'CPA --.-s');
  const replayStatusBadge = h('span', { class: 'hs-replay-status', hidden: true });

  const replayViewButtons = new Map();
  const replayViewsWrap = h(
    'div',
    { class: 'hs-replay-views', role: 'radiogroup', 'aria-label': 'Replay camera view' },
    REPLAY_VIEWS.map((rv, idx) => {
      const btn = h(
        'button',
        {
          type: 'button',
          class: 'hs-seg-btn',
          role: 'radio',
          'aria-checked': 'false',
          tabIndex: idx === 0 ? 0 : -1,
          dataset: { val: rv.id },
        },
        rv.label,
      );
      replayViewButtons.set(rv.id, btn);
      return btn;
    }),
  );

  const btnReplayRoot = h('button', { type: 'button', class: 'hs-btn hs-btn-xs', title: 'Jump back to root-cause replay start' }, '\u23ee Root');
  const btnReplayCpaJump = h('button', { type: 'button', class: 'hs-btn hs-btn-xs', title: 'Jump to 15 s before closest approach', hidden: true }, 'CPA \u221215s');
  const btnReturnHotSpot = h('button', { type: 'button', class: 'hs-btn hs-btn-primary hs-btn-xs' }, '\u2190 Hot-Spot Map');
  const btnExitReplay = h('button', { type: 'button', class: 'hs-btn hs-btn-xs' }, 'Exit');
  const replayBanner = h(
    'div',
    { class: 'hs-replay-banner', role: 'region', 'aria-label': 'Active hot-spot replay HUD', hidden: true },
    replayDotEl,
    replayBannerLabel,
    replayCpaBadge,
    replayStatusBadge,
    replayViewsWrap,
    h('div', { class: 'hs-replay-banner-actions' }, btnReplayRoot, btnReplayCpaJump, btnReturnHotSpot, btnExitReplay),
  );

  function syncBanner() {
    const show = Boolean(activeReplay) && !state.overlayVisible;
    replayBanner.hidden = !show;
    if (!show) return;

    replayDotEl.style.background = activeReplay.dotColor || '#ef4444';
    replayBannerLabel.textContent = activeReplay.shortSummary || activeReplay.label;

    const targetT = Number.isFinite(activeReplay.tCpaSec) ? activeReplay.tCpaSec : activeReplay.tTriggerSec;
    const simT = activeReplay.currentSimT;
    if (Number.isFinite(targetT) && Number.isFinite(simT)) {
      const dt = targetT - simT;
      if (dt > 0.05) {
        replayCpaBadge.textContent = `CPA in ${dt.toFixed(1)}s`;
        replayCpaBadge.classList.toggle('is-imminent', dt <= 5.0);
      } else if (dt >= -0.25) {
        replayCpaBadge.textContent = 'AT CPA';
        replayCpaBadge.classList.add('is-imminent');
      } else {
        replayCpaBadge.textContent = `Past +${Math.abs(dt).toFixed(1)}s`;
        replayCpaBadge.classList.remove('is-imminent');
      }
    } else {
      replayCpaBadge.textContent = 'CPA --.-s';
      replayCpaBadge.classList.remove('is-imminent');
    }

    for (const [vm, btn] of replayViewButtons.entries()) {
      const active = activeReplay.viewMode === vm;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
      btn.tabIndex = active ? 0 : -1;
    }

    const startT = activeReplay.startSimT;
    const jumpT = activeReplay.cpaJumpSec;
    btnReplayCpaJump.hidden = !(Number.isFinite(jumpT) && Number.isFinite(startT) && jumpT > startT + 2);

    const ver = activeReplay.verification;
    if (ver?.status === 'drifted') {
      replayStatusBadge.hidden = false;
      replayStatusBadge.textContent = '\u26a0 Re-sim drifted';
      replayStatusBadge.className = 'hs-replay-status is-warn';
      const detail = Number.isFinite(ver.actualLatFt)
        ? `Re-simulated separation was ${ver.actualLatFt} ft lat / ${ver.actualVertFt ?? '?'} ft vert (dataset lacks a baked snapshot for this OS/browser).`
        : 'Cross-OS or version drift: this dataset has no baked snapshot for this event, so browser re-simulation diverged from the logged CPA.';
      replayStatusBadge.title = detail;
    } else if (activeReplay.source === 'baked') {
      replayStatusBadge.hidden = false;
      replayStatusBadge.textContent = 'Exact snapshot';
      replayStatusBadge.className = 'hs-replay-status is-ok';
      replayStatusBadge.title = 'Loaded from a pre-baked root-cause snapshot embedded in the dataset (OS- and browser-independent).';
    } else {
      replayStatusBadge.hidden = true;
      replayStatusBadge.textContent = '';
      replayStatusBadge.title = '';
    }
  }

  // ---- Shared Encounter Telemetry & Replay Builder -----------------------
  function buildEncounterDetailNodes(activeItem, fallbackCluster) {
    const sc = activeItem.scenario ?? activeItem;
    const callsigns = `${activeItem.idA ?? '?'} (${activeItem.typeA ?? '?'}) vs ${activeItem.idB ?? '?'} (${activeItem.typeB ?? '?'})`;
    const phases = (activeItem.phaseA || activeItem.phaseB)
      ? `${activeItem.phaseA ?? '?'} vs ${activeItem.phaseB ?? '?'}`
      : (fallbackCluster?.dominantPhases?.[0]?.key ?? '\u2014');
    const kindText = safeKindLabel(activeItem.primaryKind);
    const ruleText = activeItem.rule || fallbackCluster?.dominantRules?.[0]?.key || kindText;

    const minLat = activeItem.minLatFt ?? activeItem.latFt;
    const minVert = activeItem.minVertFt ?? activeItem.vertFt;
    const sepParts = [];
    if (Number.isFinite(minLat)) sepParts.push(`${fmtInt(minLat)} ft lat`);
    if (Number.isFinite(minVert)) sepParts.push(`${fmtInt(minVert)} ft vert`);
    if (activeItem.collision || activeItem.primaryKind === 'collision') sepParts.push('COLLISION');
    else if (activeItem.nmac) sepParts.push('NMAC');
    const sepText = sepParts.length ? sepParts.join(' \u00b7 ') : '\u2014';

    const windMag = Number.isFinite(sc.windFromMagDeg) ? `${String(Math.round(sc.windFromMagDeg)).padStart(3, '0')}\u00b0M` : null;
    const windStr = windMag && Number.isFinite(sc.windKt)
      ? `${windMag}/${Math.round(sc.windKt)} kt`
      : (sc.windBucket ? formatWindLabel(sc.windBucket) : '\u2014');
    const towerStr = formatTowerLabel(sc.towerMode ?? (sc.proceduresOnly ? 'off' : 'on'));
    const errStr = sc.pilotProfile && sc.pilotProfile !== 'ideal'
      ? formatPilotProfileLabel(sc.pilotProfile)
      : formatErrorLabel(sc.errorProfile ?? 'none');
    const tempStr = (sc.tempTag && sc.tempTag !== 'standard') || (Number.isFinite(sc.fieldTempC) && (sc.fieldTempC >= 25 || sc.fieldTempC <= -10))
      ? ` \u00b7 ${formatTempTagLabel(sc.tempTag ?? (sc.fieldTempC >= 25 ? 'hot' : 'cold'))}`
      : '';
    const trigT = activeItem.tTriggerSec ?? activeItem.t;

    const kv = h(
      'dl',
      { class: 'hs-insp-kv' },
      h('dt', {}, 'Pair'),
      h('dd', { class: 'hs-mono' }, callsigns),
      h('dt', {}, 'Phases'),
      h('dd', {}, phases),
      h('dt', {}, 'Rule'),
      h('dd', {}, String(ruleText)),
      h('dt', {}, 'Min Sep'),
      h('dd', { class: 'hs-mono' }, sepText),
      h('dt', {}, 'Wind / T'),
      h('dd', { class: 'hs-mono' }, `${windStr}${tempStr} \u00b7 T+${fmtClock(trigT)}`),
      h('dt', {}, 'Mode'),
      h(
        'dd',
        {},
        `${towerStr} \u00b7 ${errStr}`,
        ...(activeItem.hasPilotError === true ? [' ', h('span', { class: 'hs-pilot-error-badge' }, 'Pilot error')] : []),
      ),
    );

    const replayModes = [
      ['2d', '\u25b6 2D'],
      ['3d-chase', '\u25b6 3D'],
      ['3d-tower', '\u25b6 Tower'],
      ['3d-cockpit', '\u25b6 Cockpit'],
    ];
    const replayRow = h(
      'div',
      { class: 'hs-replay-actions', role: 'group', 'aria-label': 'Replay encounter camera modes' },
      replayModes.map(([vm, label]) =>
        h(
          'button',
          {
            type: 'button',
            class: `hs-btn hs-btn-xs${vm === '3d-chase' ? ' hs-btn-primary' : ''}`,
            disabled: replayRunning,
            onclick: () => launchReplay(activeItem, vm),
          },
          label,
        ),
      ),
    );

    return { kv, replayRow };
  }

  // ---- Tab 2: Top-N Stacked Cluster Cards + Inline Event Inspector -------
  function renderTopNTab() {
    clear(panelTopN);
    if (!state.meta) {
      panelTopN.appendChild(h('p', { class: 'hs-empty-note' }, 'Load a campaign on the Runs tab to rank hot-spot clusters.'));
      return;
    }

    // Optional Pinned Individual Clicked Map Event Card at top
    if (state.selectedEvent) {
      const ev = state.selectedEvent;
      const tierInfo = tierInfoFor(ev.maxTier ?? (ev.severity === 'red' ? 3 : ev.hasTowerHitl ? 2 : 1));
      const { kv, replayRow } = buildEncounterDetailNodes(ev, null);
      const dismissBtn = h(
        'button',
        {
          type: 'button',
          class: 'hs-icon-btn',
          'aria-label': 'Dismiss selected map event',
          title: 'Dismiss selected event',
          onclick: () => {
            state.selectedEvent = null;
            renderTopNTab();
            pushOverlayState();
          },
        },
        '\u2715',
      );
      panelTopN.appendChild(
        h(
          'section',
          { class: 'hs-event-pinned', 'aria-label': 'Selected map encounter inspector' },
          h(
            'div',
            { class: 'hs-insp-head' },
            h('strong', { class: 'hs-insp-title' }, `Map Event \u00b7 ${safeKindLabel(ev.primaryKind)}`),
            h(
              'div',
              { class: 'hs-run-actions' },
              ...(ev.hasPilotError === true ? [h('span', { class: 'hs-pilot-error-badge' }, 'Pilot error')] : []),
              h('span', { class: `hs-tier-badge ${tierInfo.cls}` }, h('span', { class: 'hs-dot', 'aria-hidden': 'true' }), tierInfo.shortLabel),
              dismissBtn,
            ),
          ),
          kv,
          replayRow,
          replayProgBox,
        ),
      );
    }

    const clusters = activeSliceClusters();
    if (clusters.length === 0) {
      panelTopN.appendChild(
        h('p', { class: 'hs-empty-note' }, 'No hot-spot clusters match the active OODA tiers and slice filters.'),
      );
      return;
    }

    if (state.selectedClusterRank == null && !state.selectedEvent) {
      state.selectedClusterRank = clusters[0].rank ?? 1;
      state.selectedExampleIdx = 0;
    }

    const listEl = h('div', { class: 'hs-cluster-list' });
    for (const cl of clusters) {
      const rank = cl.rank ?? 0;
      const isSelected = !state.selectedEvent && state.selectedClusterRank === rank;
      const domKind = cl.dominantKinds?.[0]?.key ?? cl.primaryKind ?? '';
      const tierInfo = tierInfoFor(cl.dominantTier ?? (cl.redCount > 0 ? 3 : cl.towerHitlCount > 0 ? 2 : 1));
      const shiftFt = cl.meanShiftFt ?? cl.meanTriggerToCpaFt ?? 0;

      const headBtn = h(
        'button',
        {
          type: 'button',
          class: 'hs-cluster-head',
          'aria-expanded': String(isSelected),
          onclick: () => {
            if (isSelected) {
              state.selectedClusterRank = null;
            } else {
              state.selectedClusterRank = rank;
              state.selectedExampleIdx = 0;
              state.selectedEvent = null;
            }
            renderTopNTab();
            pushOverlayState();
          },
        },
        h(
          'div',
          { class: 'hs-cluster-top' },
          h(
            'span',
            { class: 'hs-cluster-title' },
            h('span', { class: 'hs-cluster-rank hs-mono' }, `#${rank}`),
            h('span', {}, String(cl.location ?? 'Unknown')),
          ),
          h(
            'span',
            { class: `hs-tier-badge ${tierInfo.cls}` },
            h('span', { class: 'hs-dot', 'aria-hidden': 'true' }),
            `${fmtRate(cl.ratePerHr)}/hr`,
          ),
        ),
        h(
          'div',
          { class: 'hs-cluster-sub' },
          h('span', {}, safeKindLabel(domKind)),
          h('span', { class: 'hs-mono' }, `Shift ${fmtInt(shiftFt)} ft`),
        ),
      );

      const card = h('article', { class: `hs-cluster-card${isSelected ? ' is-selected' : ''}` }, headBtn);

      if (isSelected) {
        const examples = Array.isArray(cl.replayExamples) ? cl.replayExamples : [];
        const safeExIdx = Math.min(Math.max(0, state.selectedExampleIdx), Math.max(0, examples.length - 1));
        const activeEx = examples[safeExIdx] ?? null;

        const inlineBody = h('div', { class: 'hs-cluster-inline-insp' });
        if (examples.length > 1) {
          const exRow = h('div', { class: 'hs-ex-switcher', role: 'group', 'aria-label': 'Cluster replay examples' });
          examples.forEach((_ex, i) => {
            exRow.appendChild(
              h(
                'button',
                {
                  type: 'button',
                  class: `hs-btn hs-btn-xs${i === safeExIdx ? ' hs-btn-primary' : ''}`,
                  'aria-pressed': String(i === safeExIdx),
                  onclick: () => {
                    state.selectedExampleIdx = i;
                    renderTopNTab();
                  },
                },
                `Ex ${i + 1}`,
              ),
            );
          });
          if (activeEx?.hasPilotError === true) {
            exRow.appendChild(h('span', { class: 'hs-pilot-error-badge' }, 'Pilot error'));
          }
          inlineBody.appendChild(exRow);
        } else if (activeEx?.hasPilotError === true) {
          inlineBody.appendChild(
            h('div', { class: 'hs-ex-switcher' }, h('span', { class: 'hs-pilot-error-badge' }, 'Pilot error')),
          );
        }

        if (activeEx) {
          const { kv, replayRow } = buildEncounterDetailNodes(activeEx, cl);
          inlineBody.append(kv, replayRow, replayProgBox);
        } else {
          inlineBody.appendChild(h('p', { class: 'hs-empty-note' }, 'No replay example stored for this cluster.'));
        }
        card.appendChild(inlineBody);
      }

      listEl.appendChild(card);
    }

    panelTopN.appendChild(listEl);
  }

  // ---- Deterministic 2D / 3D / Tower / Cockpit Replay --------------------
  async function launchReplay(target, viewMode) {
    if (isDisposed() || !target || replayRunning) return;
    setError('');
    replayRunning = true;

    const trigSec = Number(target.tTriggerSec ?? target.t);
    const trigLabel = Number.isFinite(trigSec) ? `T+${fmtClock(trigSec)}` : 'trigger';
    replayProgBox.hidden = false;
    replayProgLabel.textContent = `Fast-forwarding to ${trigLabel}\u2026 0%`;
    replayProgFill.style.width = '0%';
    replayProgTrack.setAttribute('aria-valuenow', '0');
    if (state.activeTab === 'vertical') renderVerticalPocketCard();
    else renderTopNTab();

    try {
      const scenario = target.scenario ?? null;
      const designRunId = (state.mode === 'delta' && state.deltaPreset === 'design_b_minus_a' && hasValidShelfPair())
        ? state.shelf.compareBId
        : state.shelf.activeId;
      // Never bleed live editor edits into a loaded dataset whose stored designs are null (built-in Moose Jaw baseline).
      const hasDatasetDesigns = Boolean(designRunId && datasetDesignsByRunId.has(designRunId));
      const designs = hasDatasetDesigns
        ? (datasetDesignsByRunId.get(designRunId) ?? null)
        : (state.meta ? (state.meta.designs ?? null) : (typeof getActiveDesigns === 'function' ? getActiveDesigns() : null));
      let builtPreview = null;
      if (typeof buildReplaySpec === 'function') {
        builtPreview = buildReplaySpec(target, scenario, designs);
      }

      // Check for an embedded pre-baked root-cause snapshot first (0 ms load, 100% OS/browser-independent).
      let embeddedSnapshot = null;
      const snapKey = builtPreview?.snapshotKey ?? replaySnapshotKey(target, scenario);
      if (snapKey && hasDataWorker()) {
        try {
          const snapRes = await workerRequest('getReplaySnapshot', { key: snapKey, runId: designRunId });
          if (snapRes?.ok && snapRes.entry?.snapshot) {
            embeddedSnapshot = snapRes.entry;
          }
        } catch {
          // Fall back to deterministic worker re-sim
        }
      }
      if (isDisposed()) return;

      const startPreviewSec = embeddedSnapshot?.startSec ?? builtPreview?.stopAtSec;
      const startLabel = Number.isFinite(startPreviewSec) ? `T+${fmtClock(startPreviewSec)}` : trigLabel;
      replayProgLabel.textContent = embeddedSnapshot
        ? `Loading exact root-cause snapshot (${startLabel})\u2026`
        : `Fast-forwarding to root cause (${startLabel})\u2026 0%`;

      const rawReplay = await replayCtrl.run({
        eventOrExample: target,
        scenario,
        datasetDesigns: designs,
        leadSec: null,
        embeddedSnapshot,
        onProgress(p) {
          if (isDisposed() || !replayRunning) return;
          const pct = Math.max(0, Math.min(100, Math.round((Number(p?.fraction) || 0) * 100)));
          replayProgLabel.textContent = `Fast-forwarding to root cause (${startLabel})\u2026 ${pct}%`;
          replayProgFill.style.width = `${pct}%`;
          replayProgTrack.setAttribute('aria-valuenow', String(pct));
        },
      });
      if (isDisposed()) return;

      const rMeta = rawReplay?.replayMeta ?? {};
      const idA = rawReplay?.idA ?? rMeta.idA ?? target.idA ?? null;
      const idB = rawReplay?.idB ?? rMeta.idB ?? target.idB ?? null;
      const kindText = safeKindLabel(target.primaryKind);
      const fallbackLabel = `${idA ?? '?'} vs ${idB ?? '?'} \u00b7 ${kindText}`;
      const label = rawReplay?.label || rMeta.label || fallbackLabel;
      const replayResult = {
        ...rMeta,
        ...rawReplay,
        idA,
        idB,
        label,
      };

      const minLat = target.minLatFt ?? target.latFt;
      const minVert = target.minVertFt ?? target.vertFt;
      const sepCompact = (Number.isFinite(minLat) && Number.isFinite(minVert))
        ? ` \u00b7 ${Math.round(minLat)}\u00d7${Math.round(minVert)} ft`
        : '';
      const tierInfo = tierInfoFor(target.maxTier ?? (target.severity === 'red' ? 3 : target.hasTowerHitl ? 2 : 1));
      const rawCpaT = target.cpaT ?? target.tCpaSec ?? target.cpa?.t;
      const cpaT = (rawCpaT == null || rawCpaT === '') ? NaN : Number(rawCpaT);
      const rawStartT = rawReplay?.snapshot?.t ?? rawReplay?.stopAtSec ?? rMeta.stopAtSec;
      const startSimT = (rawStartT == null || rawStartT === '') ? NaN : Number(rawStartT);
      const rawJumpT = rawReplay?.cpaJumpSec ?? rMeta.cpaJumpSec;
      const cpaJumpSec = (rawJumpT == null || rawJumpT === '') ? NaN : Number(rawJumpT);

      activeReplay = {
        label,
        shortSummary: `${idA ?? '?'} vs ${idB ?? '?'} \u00b7 ${kindText}${sepCompact}`,
        dotColor: tierInfo.color,
        viewMode,
        tTriggerSec: Number.isFinite(trigSec) ? trigSec : null,
        tCpaSec: Number.isFinite(cpaT) ? cpaT : (Number.isFinite(trigSec) ? trigSec : null),
        startSimT: Number.isFinite(startSimT) ? startSimT : null,
        cpaJumpSec: Number.isFinite(cpaJumpSec) ? cpaJumpSec : null,
        currentSimT: Number.isFinite(startSimT) ? startSimT : null,
        source: rawReplay?.source ?? 'resim',
        verification: rawReplay?.verification ?? null,
        idA,
        idB,
      };
      const cameraState = resolveReplayCamera(viewMode);

      state.overlayVisible = false;
      state.filterPopoverOpen = false;
      clearVertExpandedForReplay();
      if (viewMode !== '2d') state.viewMode = '3d';
      syncVisibility();
      pushOverlayState();

      onApplyReplay?.({ replayResult, viewMode, cameraState });
    } catch (err) {
      if (isDisposed()) return;
      if (err?.cancelled || err?.canceled || err?.name === 'AbortError' || /cancel/i.test(String(err?.message || ''))) {
        notify('Replay canceled.');
      } else {
        setError(plainErrorText(err, 'Could not build encounter replay.'));
      }
    } finally {
      replayRunning = false;
      replayProgBox.hidden = true;
      if (!isDisposed()) {
        if (state.activeTab === 'vertical') renderVerticalPocketCard();
        else if (state.activeTab === 'topn') renderTopNTab();
      }
    }
  }

  // ---- Replay HUD Event Wiring -------------------------------------------
  const replayViewRadioCleanup = wireRadioGroup(replayViewsWrap, {
    onSelect: (radio) => {
      const vm = radio.dataset.val;
      if (!activeReplay || !vm) return;
      activeReplay.viewMode = vm;
      const cam = resolveReplayCamera(vm);
      state.viewMode = cam?.view === '3d' ? '3d' : '2d';
      syncBanner();
      onSwitchReplayView?.(vm, cam, activeReplay.idA);
    },
  });

  btnCancelReplay.addEventListener('click', () => { replayCtrl.cancel(); });

  btnReplayRoot.addEventListener('click', () => {
    if (!activeReplay || !Number.isFinite(activeReplay.startSimT)) return;
    onSeekReplay?.(activeReplay.startSimT, 'root');
  });

  btnReplayCpaJump.addEventListener('click', () => {
    if (!activeReplay || !Number.isFinite(activeReplay.cpaJumpSec)) return;
    onSeekReplay?.(activeReplay.cpaJumpSec, 'cpa_lead');
  });

  btnReturnHotSpot.addEventListener('click', () => {
    pauseClock?.();
    ensure2dView?.();
    state.viewMode = '2d';
    state.inspectorOpen = true;
    setRightMode?.('hotspot');
    setOverlayVisible(true);
  });

  btnExitReplay.addEventListener('click', () => {
    activeReplay = null;
    state.overlayVisible = false;
    syncVisibility();
    pushOverlayState();
    onRestoreNormal?.();
  });

  return {
    replayBanner,
    replayProgBox,
    hasActiveReplay: () => Boolean(activeReplay),
    buildEncounterDetailNodes,
    renderTopNTab,
    syncBanner,
    onReplayTick(simT) {
      if (isDisposed() || !activeReplay) return;
      if (Number.isFinite(simT)) {
        activeReplay.currentSimT = simT;
        syncBanner();
      }
    },
    onViewChanged(viewMode) {
      if (!activeReplay) return;
      if (viewMode === '2d') activeReplay.viewMode = '2d';
      else if (activeReplay.viewMode === '2d') activeReplay.viewMode = '3d-chase';
    },
    clearActiveReplay() {
      if (!activeReplay) return;
      activeReplay = null;
      syncVisibility();
      pushOverlayState();
    },
    dispose() {
      try { replayViewRadioCleanup(); } catch { /* ignore */ }
      try { replayCtrl.cancel(); } catch { /* ignore */ }
      try { replayCtrl.dispose(); } catch { /* ignore */ }
      activeReplay = null;
      replayBanner.remove();
    },
  };
}
