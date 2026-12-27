// Right-Inspector KPI Strip, Multi-Run Comparison Shelf (Runs), Delta CI Table, and H x G Fleet-Mix Matrix views.
// Split from hotspot-panel.js (Step 5k.2, PR 2B). Zero module-level mutable DOM state; safe h()/clear()/textContent only.

import { h, clear } from '../../ui-kit/dom.js';
import { wireRadioGroup } from '../../ui-kit/tabs.js';
import { DELTA_PRESETS, MATRIX_METRICS } from './hotspot-schema.js';
import {
  fmtInt,
  fmtCompactCount,
  fmtRate,
  fmtSigned,
  fmtHours,
  diffOrNull,
  formatTempTagLabel,
  formatPilotProfileLabel,
  plainErrorText,
  readRateVal,
  normalizeMapKpis,
  pickCiEntry,
  resolvePresetAvailability,
  buildRunPilotKpiParts,
  buildDeltaPilotKpiParts,
} from './hotspot-panel-format.js';

/**
 * Creates the KPI Strip, Runs Shelf cards, Delta 95% CI table, and Interactive Fleet-Mix Matrix renderers.
 * All mutable UI state (`expandedRunDetails`, `renamingRunId`, radio cleanups) is scoped per workspace instance.
 */
export function createHotSpotKpiViews({
  state,
  isDisposed,
  kpiStrip,
  tierCountBadges,
  shelfDynamicWrap,
  shelfDesignStatusEl,
  panelDelta,
  panelMatrix,
  sliceSelects,
  datasetDesignsByRunId,
  extractRunDesigns,
  onApplyDesigns,
  setError,
  onSelectShelfRun,
  onRenameShelfRun,
  onAssignCompareSlot,
  onRemoveShelfRun,
  setAnalysisMode,
  setOverlayVisible,
  setActiveTab,
  syncFilterBadge,
  requestSliceQuery,
}) {
  const expandedRunDetails = new Set();
  let renamingRunId = null;
  let deltaRadioCleanup = null;
  let matrixRadioCleanup = null;

  // ---- Top KPI Strip -----------------------------------------------------
  function renderKpiStrip() {
    clear(kpiStrip);
    const s = state.slice;
    if (!state.meta) {
      kpiStrip.appendChild(h('span', { class: 'hs-kpi-empty' }, 'Add a .hotspot.json / .gz file or run a sweep below.'));
      return;
    }
    if (!s) {
      kpiStrip.appendChild(h('span', { class: 'hs-kpi-empty' }, 'Computing slice\u2026'));
      return;
    }

    if (s.mode === 'delta') {
      const ciMap = s.kpis ?? (s.isPaired ? s.pairedKpis : s.welchKpis) ?? {};
      const kA = normalizeMapKpis(s.kpisA ?? s.sliceA);
      const kB = normalizeMapKpis(s.kpisB ?? s.sliceB);
      tierCountBadges.get('green').textContent = fmtCompactCount(kA.tierCounts[0]);
      tierCountBadges.get('yellow').textContent = fmtCompactCount(kA.tierCounts[1]);
      tierCountBadges.get('purple').textContent = fmtCompactCount(kA.tierCounts[2]);
      tierCountBadges.get('red').textContent = fmtCompactCount(kA.tierCounts[3]);
      const uDiff = s.unpairedDiffs ?? {};
      const hasCi = s.ciKind === 'paired_crn' || s.ciKind === 'welch_unpaired' || Boolean(s.isPaired);
      const items = [
        { label: '\u0394 NMAC', entry: pickCiEntry(ciMap, ['nmacCriticalPerHr', 'nmacPerHr', 'redPerHr']), fallbackDiff: uDiff.nmacCriticalPerHr ?? diffOrNull(kA.nmacPerHr, kB.nmacPerHr), higherBetter: false },
        { label: '\u0394 HITL', entry: pickCiEntry(ciMap, ['towerHitlPerHr', 'hitlPerHr', 'purplePerHr']), fallbackDiff: uDiff.towerHitlPerHr ?? diffOrNull(kA.hitlPerHr, kB.hitlPerHr), higherBetter: false },
        { label: '\u0394 Breakouts', entry: pickCiEntry(ciMap, ['pilotAbortPerHr', 'abortsPerHr', 'yellowPerHr']), fallbackDiff: uDiff.pilotAbortPerHr ?? diffOrNull(kA.abortsPerHr, kB.abortsPerHr), higherBetter: false },
        { label: '\u0394 Ldg', entry: pickCiEntry(ciMap, ['landingsPerHr']), fallbackDiff: uDiff.landingsPerHr ?? diffOrNull(kA.landingsPerHr, kB.landingsPerHr), higherBetter: true },
      ];
      for (const it of items) {
        const val = hasCi && it.entry ? it.entry.mean : it.fallbackDiff;
        let cls = 'hs-kpi-chip';
        if (hasCi && it.entry) {
          if (it.entry.hi < -1e-6) cls += it.higherBetter ? ' is-bad' : ' is-good';
          else if (it.entry.lo > 1e-6) cls += it.higherBetter ? ' is-good' : ' is-bad';
        }
        const ciStr = hasCi && it.entry ? ` [${fmtSigned(it.entry.lo)}, ${fmtSigned(it.entry.hi)}]` : '';
        kpiStrip.appendChild(
          h(
            'span',
            { class: cls, title: `${it.label}: ${fmtSigned(val)}/hr${ciStr}` },
            h('span', { class: 'hs-kpi-label' }, it.label),
            h('strong', { class: 'hs-mono' }, fmtSigned(val)),
          ),
        );
      }
      return;
    }

    const k = normalizeMapKpis(s.kpis);
    tierCountBadges.get('green').textContent = fmtCompactCount(k.tierCounts[0]);
    tierCountBadges.get('yellow').textContent = fmtCompactCount(k.tierCounts[1]);
    tierCountBadges.get('purple').textContent = fmtCompactCount(k.tierCounts[2]);
    tierCountBadges.get('red').textContent = fmtCompactCount(k.tierCounts[3]);

    const chips = [
      { label: 'NMAC', val: fmtRate(k.nmacPerHr), dot: 'hs-tier-red' },
      { label: 'HITL', val: fmtRate(k.hitlPerHr), dot: 'hs-tier-purple' },
      { label: 'Breakouts', val: fmtRate(k.abortsPerHr), dot: 'hs-tier-yellow', tip: 'Yellow Tier 1 Breakouts (and minor airborne pilot deconfliction aborts)' },
      { label: 'Routine', val: fmtRate(k.routinePerHr), dot: 'hs-tier-green' },
      { label: 'Ldg', val: fmtRate(k.landingsPerHr), dot: 'hs-tier-accent' },
    ];
    for (const c of chips) {
      kpiStrip.appendChild(
        h(
          'span',
          { class: `hs-kpi-chip ${c.dot}`, title: c.tip ? `${c.tip}: ${c.val} /hr` : `${c.label}: ${c.val} /hr` },
          h('span', { class: 'hs-dot', 'aria-hidden': 'true' }),
          h('span', { class: 'hs-kpi-label' }, c.label),
          h('strong', { class: 'hs-mono' }, c.val),
        ),
      );
    }
  }

  // ---- Tab 1: Multi-Run Comparison Shelf ---------------------------------
  function describeRunDesigns(designs) {
    const parts = [];
    if (designs?.astraDesign) parts.push('custom Grob design');
    if (designs?.harvardDesign) parts.push('custom Harvard design');
    if (designs?.policy) parts.push('policy overrides');
    if (parts.length === 0) {
      return 'Restore published Moose Jaw Baseline Grob/Harvard patterns & default policy in the live sim (restarts from 0:00)';
    }
    return `Apply ${parts.join(' + ')} to the live sim and restart from 0:00`;
  }

  function handleFlyShelfDesign(run) {
    if (isDisposed() || !run || typeof onApplyDesigns !== 'function') return;
    const designs = datasetDesignsByRunId.get(run.id)
      ?? (run.isActive && state.meta ? extractRunDesigns(state.meta) : null);
    let res;
    try {
      res = onApplyDesigns({
        astraDesign: designs?.astraDesign ?? null,
        harvardDesign: designs?.harvardDesign ?? null,
        policy: designs?.policy ?? null,
        label: run.label,
      });
    } catch (err) {
      res = { ok: false, message: plainErrorText(err, `Could not apply "${run.label}".`) };
    }
    if (res && res.ok === false) {
      const msg = plainErrorText(res.message, `Could not apply "${run.label}".`);
      setError(msg);
      shelfDesignStatusEl.hidden = true;
      shelfDesignStatusEl.textContent = '';
      return;
    }
    setError('');
    const msg = (res && typeof res.message === 'string' && res.message.trim())
      ? res.message.trim()
      : `Applied "${run.label}" to live sim.`;
    shelfDesignStatusEl.textContent = msg;
    shelfDesignStatusEl.hidden = false;
  }

  function renderRunsTab() {
    clear(shelfDynamicWrap);
    const runs = state.shelf.runs;

    if (runs.length === 0) {
      shelfDynamicWrap.appendChild(
        h('p', { class: 'hs-empty-note' }, 'No runs loaded yet. Load 1\u20134 .hotspot.json / .gz campaigns or run a Quick Browser Sweep to compare them side by side.'),
      );
      return;
    }

    for (const run of runs) {
      const hl = run.headline ?? {};
      const isRenaming = renamingRunId === run.id;
      const makeSelectBtn = () => h(
        'button',
        {
          type: 'button',
          class: `hs-run-select-btn${run.isActive ? ' is-active' : ''}`,
          'aria-pressed': String(Boolean(run.isActive)),
          title: run.isActive ? `Active campaign: ${run.label}` : `Select campaign ${run.label}`,
          onclick: () => {
            if (!run.isActive) onSelectShelfRun(run.id);
          },
        },
        h('span', { class: 'hs-run-active-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'hs-run-title-text' }, run.label),
      );
      let headPrimary;
      if (isRenaming) {
        const nameInput = h('input', {
          type: 'text',
          class: 'hs-run-name-input',
          value: run.label,
          maxLength: '60',
          'aria-label': `Rename campaign ${run.label}`,
        });
        let finished = false;
        const finishRename = (save, { restoreFocus = false } = {}) => {
          if (finished) return;
          finished = true;
          renamingRunId = null;
          const trimmed = nameInput.value.trim();
          if (save && trimmed && trimmed !== run.label) {
            onRenameShelfRun(run.id, trimmed);
          } else if (nameInput.isConnected) {
            // Swap only the input in-place so sibling button clicks are never swallowed on mousedown/blur.
            const restoredBtn = makeSelectBtn();
            nameInput.replaceWith(restoredBtn);
            if (restoreFocus) restoredBtn.focus?.({ preventScroll: true });
          }
        };
        nameInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            finishRename(true, { restoreFocus: true });
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            finishRename(false, { restoreFocus: true });
          }
        });
        nameInput.addEventListener('blur', () => finishRename(true, { restoreFocus: false }));
        queueMicrotask(() => {
          if (nameInput.isConnected) {
            nameInput.focus();
            nameInput.select();
          }
        });
        headPrimary = nameInput;
      } else {
        headPrimary = makeSelectBtn();
      }

      const btnRename = h(
        'button',
        {
          type: 'button',
          class: 'hs-icon-btn',
          'aria-label': `Rename ${run.label}`,
          title: `Rename ${run.label}`,
          onclick: () => {
            renamingRunId = isRenaming ? null : run.id;
            renderRunsTab();
          },
        },
        '\u270e',
      );

      const runDesigns = datasetDesignsByRunId.get(run.id)
        ?? (run.isActive && state.meta ? extractRunDesigns(state.meta) : null);
      const btnFlyDesign = typeof onApplyDesigns === 'function'
        ? h(
            'button',
            {
              type: 'button',
              class: 'hs-btn hs-btn-xs',
              'aria-label': `Fly design for ${run.label} in live sim`,
              title: describeRunDesigns(runDesigns),
              onclick: () => handleFlyShelfDesign(run),
            },
            'Fly Design',
          )
        : null;
      const btnSlotA = h(
        'button',
        {
          type: 'button',
          class: `hs-slot-chip${run.isCompareA ? ' is-a' : ''}`,
          'aria-pressed': String(Boolean(run.isCompareA)),
          title: 'Set as Baseline A for B \u2212 A comparison',
          onclick: () => onAssignCompareSlot(run.id, 'A'),
        },
        'A',
      );
      const btnSlotB = h(
        'button',
        {
          type: 'button',
          class: `hs-slot-chip${run.isCompareB ? ' is-b' : ''}`,
          'aria-pressed': String(Boolean(run.isCompareB)),
          title: 'Set as Candidate B for B \u2212 A comparison',
          onclick: () => onAssignCompareSlot(run.id, 'B'),
        },
        'B',
      );
      const btnRemove = h(
        'button',
        {
          type: 'button',
          class: 'hs-icon-btn',
          'aria-label': `Remove ${run.label} from shelf`,
          title: `Remove ${run.label}`,
          onclick: () => {
            expandedRunDetails.delete(run.id);
            if (renamingRunId === run.id) renamingRunId = null;
            onRemoveShelfRun(run.id);
          },
        },
        '\u2715',
      );

      const metaParts = [
        ...(run.preset === 'realistic-day' ? ['Realistic CYMJ Day'] : []),
        fmtHours(run.totalMeasuredHours),
        `${fmtInt(run.totalRuns)} runs`,
        `${fmtCompactCount(run.totalEvents)} ev`,
      ];
      if (Array.isArray(run.tempTags) && run.tempTags.some((t) => t && t !== 'standard')) {
        metaParts.push(run.tempTags.map((t) => (t === 'hot' ? '+30\u00b0C' : t === 'cold' ? '\u221230\u00b0C' : 'Std')).join('/'));
      }
      if (Array.isArray(run.pilotProfiles) && run.pilotProfiles.some((p) => p && p !== 'ideal')) {
        metaParts.push(run.pilotProfiles.map((p) => (p === 'ideal' ? 'Ideal' : formatPilotProfileLabel(p))).join(' vs '));
      }
      if (run.headline?.collisions > 0) {
        metaParts.push(`${run.headline.collisions} col`);
      }

      const pilotKpiParts = buildRunPilotKpiParts(hl);

      let detailsToggle = null;
      let detailsBox = null;
      if (pilotKpiParts.length > 0) {
        const detailsId = `hs-run-details-${String(run.id).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const isExpanded = expandedRunDetails.has(run.id);
        detailsBox = h(
          'div',
          { id: detailsId, class: 'hs-run-pilot-kpis hs-mono', hidden: !isExpanded },
          ...pilotKpiParts.map((part) => h('span', { class: 'hs-run-detail-chip' }, part)),
        );
        detailsToggle = h(
          'button',
          {
            type: 'button',
            class: 'hs-run-details-btn',
            'aria-expanded': String(isExpanded),
            'aria-controls': detailsId,
            onclick: () => {
              const nextOpen = !expandedRunDetails.has(run.id);
              if (nextOpen) expandedRunDetails.add(run.id);
              else expandedRunDetails.delete(run.id);
              detailsBox.hidden = !nextOpen;
              detailsToggle.setAttribute('aria-expanded', String(nextOpen));
              detailsToggle.textContent = nextOpen
                ? `Details (${pilotKpiParts.length}) \u25be`
                : `Details (${pilotKpiParts.length}) \u25b8`;
            },
          },
          isExpanded ? `Details (${pilotKpiParts.length}) \u25be` : `Details (${pilotKpiParts.length}) \u25b8`,
        );
      }

      // Defect #2 fixed: plain non-interactive <article> with strict sibling interactive controls (zero nested interactives).
      const card = h(
        'article',
        { class: `hs-run-card${run.isActive ? ' is-active' : ''}`, 'aria-label': `Campaign ${run.label}` },
        h(
          'div',
          { class: 'hs-run-head' },
          headPrimary,
          h('div', { class: 'hs-run-actions' }, btnRename, ...(btnFlyDesign ? [btnFlyDesign] : []), btnSlotA, btnSlotB, btnRemove),
        ),
        h('div', { class: 'hs-run-meta hs-mono' }, metaParts.join(' \u00b7 ')),
        h(
          'div',
          { class: 'hs-run-kpis' },
          h('div', { class: 'hs-run-kpi-box hs-run-kpi-red' }, h('strong', { class: 'hs-mono' }, fmtRate(hl.nmacCriticalPerHr)), h('span', {}, 'NMAC/h')),
          h('div', { class: 'hs-run-kpi-box hs-run-kpi-purple' }, h('strong', { class: 'hs-mono' }, fmtRate(hl.towerHitlPerHr)), h('span', {}, 'HITL/h')),
          h('div', { class: 'hs-run-kpi-box hs-run-kpi-yellow' }, h('strong', { class: 'hs-mono' }, fmtRate(hl.pilotAbortPerHr)), h('span', {}, 'Brk/h')),
          h('div', { class: 'hs-run-kpi-box hs-run-kpi-ldg' }, h('strong', { class: 'hs-mono' }, fmtRate(hl.landingsPerHr)), h('span', {}, 'Ldg/h')),
        ),
        detailsToggle,
        detailsBox,
      );
      shelfDynamicWrap.appendChild(card);
    }

    // Cross-Run Compare CTA + Side-by-Side Comparison Table when >= 2 runs loaded
    if (runs.length >= 2) {
      const runA = runs.find((r) => r.id === state.shelf.compareAId) ?? null;
      const runB = runs.find((r) => r.id === state.shelf.compareBId) ?? null;
      const canCompare = Boolean(runA && runB && runA.id !== runB.id);
      const cmpLabel = canCompare
        ? `Compare B \u2212 A (${runB.label} \u2212 ${runA.label})`
        : 'Select [A] and [B] to Compare B \u2212 A';

      const btnCompareBA = h(
        'button',
        {
          type: 'button',
          class: 'hs-btn hs-btn-primary hs-btn-full',
          disabled: !canCompare,
          title: cmpLabel,
          onclick: () => {
            if (!canCompare) return;
            state.deltaPreset = 'design_b_minus_a';
            setAnalysisMode('delta');
            setOverlayVisible(true);
            setActiveTab('delta');
          },
        },
        h('span', { class: 'hs-btn-ellipsis' }, cmpLabel),
      );
      shelfDynamicWrap.appendChild(btnCompareBA);

      const tbody = h('tbody');
      for (const r of runs) {
        const hl = r.headline ?? {};
        const tag = r.isCompareA ? ' [A]' : r.isCompareB ? ' [B]' : '';
        tbody.appendChild(
          h(
            'tr',
            {},
            h('td', {}, `${r.label}${tag}`),
            h('td', { class: 'hs-mono hs-num-col' }, fmtRate(hl.nmacCriticalPerHr)),
            h('td', { class: 'hs-mono hs-num-col' }, fmtRate(hl.towerHitlPerHr)),
            h('td', { class: 'hs-mono hs-num-col' }, fmtRate(hl.pilotAbortPerHr)),
            h('td', { class: 'hs-mono hs-num-col' }, fmtRate(hl.landingsPerHr)),
          ),
        );
      }
      shelfDynamicWrap.appendChild(
        h(
          'div',
          { class: 'hs-shelf-table-wrap' },
          h(
            'table',
            { class: 'hs-table', 'aria-label': 'Loaded campaigns side-by-side comparison' },
            h(
              'thead',
              {},
              h(
                'tr',
                {},
                h('th', { scope: 'col' }, 'Run'),
                h('th', { scope: 'col', class: 'hs-num-col' }, 'NMAC'),
                h('th', { scope: 'col', class: 'hs-num-col' }, 'HITL'),
                h('th', { scope: 'col', class: 'hs-num-col' }, 'Breakouts'),
                h('th', { scope: 'col', class: 'hs-num-col' }, 'Ldg'),
              ),
            ),
            tbody,
          ),
        ),
      );
    }
  }

  // ---- Tab 3: Delta KPIs (CRN Paired & Welch Unpaired 95% CIs) -----------
  function renderDeltaTab() {
    clear(panelDelta);
    if (!state.meta) {
      panelDelta.appendChild(h('p', { class: 'hs-empty-note' }, 'Load a multi-arm study or two Shelf runs to run Delta comparisons.'));
      return;
    }

    if (deltaRadioCleanup) {
      deltaRadioCleanup();
      deltaRadioCleanup = null;
    }
    const availMap = resolvePresetAvailability(state.meta, state.shelf);
    const presetRow = h('div', { class: 'hs-delta-presets', role: 'radiogroup', 'aria-label': 'Delta comparison presets' });
    let firstAvailBtn = null;
    let hasSelected = false;
    for (const def of DELTA_PRESETS) {
      const info = availMap.get(def.id);
      const isAvail = Boolean(info?.available);
      const isSelected = state.mode === 'delta' && state.deltaPreset === def.id && isAvail;
      if (isSelected) hasSelected = true;
      const btn = h(
        'button',
        {
          type: 'button',
          class: `hs-preset-pill${isSelected ? ' is-active' : ''}`,
          role: 'radio',
          'aria-checked': String(isSelected),
          tabIndex: isSelected ? 0 : -1,
          disabled: !isAvail,
          dataset: { val: def.id },
          title: isAvail ? def.label : (info?.reason || def.missingTip),
        },
        def.label,
      );
      if (isAvail && !firstAvailBtn) firstAvailBtn = btn;
      presetRow.appendChild(btn);
    }
    if (!hasSelected && firstAvailBtn) firstAvailBtn.tabIndex = 0;
    deltaRadioCleanup = wireRadioGroup(presetRow, {
      onSelect: (radio) => {
        const id = radio.dataset.val;
        if (!id) return;
        state.deltaPreset = id;
        setAnalysisMode('delta');
      },
    });
    panelDelta.appendChild(presetRow);

    const s = state.slice;
    if (state.mode !== 'delta' || s?.mode !== 'delta') {
      const firstAvail = [...availMap.values()].find((v) => v.available);
      panelDelta.appendChild(
        h(
          'div',
          { class: 'hs-empty-cta' },
          h('p', {}, firstAvail
            ? 'Pick a preset above or switch to Delta mode to compute 95% confidence intervals.'
            : 'Load a multi-arm campaign or add two runs to the Shelf to unlock Delta comparisons.'),
          h(
            'button',
            {
              type: 'button',
              class: 'hs-btn hs-btn-primary',
              disabled: !firstAvail,
              onclick: () => setAnalysisMode('delta'),
            },
            'Switch to Delta Mode',
          ),
        ),
      );
      return;
    }

    const labelA = String(s.labelA || 'Slice B');
    const labelB = String(s.labelB || 'Slice A');
    const ciKind = s.ciKind || (s.isPaired ? 'paired_crn' : 'none');
    const hasCi = ciKind === 'paired_crn' || ciKind === 'welch_unpaired';
    const pairedSeeds = Number(s.pairedSeeds) || 0;
    const rawA = s.kpisA ?? s.sliceA;
    const rawB = s.kpisB ?? s.sliceB;
    const kA = normalizeMapKpis(rawA);
    const kB = normalizeMapKpis(rawB);
    const ciMap = s.kpis ?? (ciKind === 'paired_crn' ? s.pairedKpis : s.welchKpis) ?? {};
    const uDiff = s.unpairedDiffs ?? {};

    let badgeNode;
    let detailMeta;
    if (ciKind === 'paired_crn') {
      badgeNode = h('span', { class: 'hs-ci-badge is-paired' }, 'CRN Paired');
      detailMeta = `${fmtInt(pairedSeeds)} paired seeds \u00b7 95% Student-t CI`;
    } else if (ciKind === 'welch_unpaired') {
      badgeNode = h('span', { class: 'hs-ci-badge is-welch' }, 'Welch Unpaired');
      const sampleEntry = pickCiEntry(ciMap, ['nmacCriticalPerHr', 'landingsPerHr', 'towerHitlPerHr']);
      const dfStr = Number.isFinite(sampleEntry?.df) ? ` \u00b7 df ${sampleEntry.df.toFixed(1)}` : '';
      detailMeta = `${fmtInt(s.nA)} vs ${fmtInt(s.nB)} runs${dfStr} \u00b7 95% CI`;
    } else {
      badgeNode = h('span', { class: 'hs-ci-badge' }, 'Point Diff');
      detailMeta = 'Need \u2265 2 runs per arm for 95% CI';
    }

    const tempSuffixMeta = state.filter.tempTag !== 'all' ? ` \u00b7 ${formatTempTagLabel(state.filter.tempTag)}` : '';
    const head = h(
      'div',
      { class: 'hs-delta-head' },
      h('strong', {}, `${labelA} \u2212 ${labelB}`),
      h('span', { class: 'hs-delta-meta hs-mono' }, badgeNode, h('span', {}, `${detailMeta}${tempSuffixMeta}`)),
    );

    const rows = [
      {
        label: 'NMAC / Crit',
        valA: kA.nmacPerHr,
        valB: kB.nmacPerHr,
        ci: pickCiEntry(ciMap, ['nmacCriticalPerHr', 'redPerHr', 'nmacPerHr']),
        unpaired: uDiff.nmacCriticalPerHr,
        higherBetter: false,
      },
      {
        label: 'Strict NMAC',
        valA: readRateVal(rawA?.nmacPerHr) ?? readRateVal(rawA?.orthogonal?.nmac?.perHr) ?? kA.nmacPerHr,
        valB: readRateVal(rawB?.nmacPerHr) ?? readRateVal(rawB?.orthogonal?.nmac?.perHr) ?? kB.nmacPerHr,
        ci: pickCiEntry(ciMap, ['nmacPerHr', 'nmacCriticalPerHr']),
        unpaired: uDiff.nmacPerHr,
        higherBetter: false,
      },
      {
        label: 'Tower HITL',
        valA: kA.hitlPerHr,
        valB: kB.hitlPerHr,
        ci: pickCiEntry(ciMap, ['towerHitlPerHr', 'hitlPerHr', 'purplePerHr']),
        unpaired: uDiff.towerHitlPerHr,
        higherBetter: false,
      },
      {
        label: 'Breakouts (T1)',
        valA: kA.abortsPerHr,
        valB: kB.abortsPerHr,
        ci: pickCiEntry(ciMap, ['pilotAbortPerHr', 'abortsPerHr', 'yellowPerHr']),
        unpaired: uDiff.pilotAbortPerHr,
        higherBetter: false,
      },
      {
        label: 'Routine (T0)',
        valA: kA.routinePerHr,
        valB: kB.routinePerHr,
        ci: pickCiEntry(ciMap, ['routineSmmPerHr', 'routinePerHr', 'greenPerHr']),
        unpaired: uDiff.routineSmmPerHr,
        higherBetter: false,
      },
      {
        label: 'Landings',
        valA: kA.landingsPerHr,
        valB: kB.landingsPerHr,
        ci: pickCiEntry(ciMap, ['landingsPerHr']),
        unpaired: uDiff.landingsPerHr,
        higherBetter: true,
      },
    ];

    const tbody = h('tbody');
    for (const r of rows) {
      const delta = hasCi && r.ci ? r.ci.mean : (Number.isFinite(r.unpaired) ? r.unpaired : diffOrNull(r.valA, r.valB));
      const ciText = hasCi && r.ci ? `[${fmtSigned(r.ci.lo)}, ${fmtSigned(r.ci.hi)}]` : '\u2014';

      let verdictText = '\u2248 Same';
      let verdictCls = 'hs-verdict-neutral';
      if (!hasCi || !r.ci) {
        verdictText = 'No CI';
      } else if (r.ci.hi < -1e-6) {
        verdictText = r.higherBetter ? '\u25bc Lower' : '\u25bc Better';
        verdictCls = r.higherBetter ? 'hs-verdict-bad' : 'hs-verdict-good';
      } else if (r.ci.lo > 1e-6) {
        verdictText = r.higherBetter ? '\u25b2 Better' : '\u25b2 Higher';
        verdictCls = r.higherBetter ? 'hs-verdict-good' : 'hs-verdict-bad';
      }

      tbody.appendChild(
        h(
          'tr',
          {},
          h(
            'td',
            {},
            h('strong', {}, r.label),
            h('span', { class: 'hs-metric-sub hs-mono' }, `${fmtRate(r.valA)} vs ${fmtRate(r.valB)}`),
          ),
          h('td', { class: 'hs-mono hs-num-col' }, fmtSigned(delta)),
          h('td', { class: 'hs-mono hs-num-col' }, ciText),
          h('td', {}, h('span', { class: `hs-verdict ${verdictCls}` }, verdictText)),
        ),
      );
    }

    const deltaPilotParts = buildDeltaPilotKpiParts(rawA, rawB);

    panelDelta.appendChild(
      h(
        'div',
        { class: 'hs-delta-wrap' },
        head,
        h(
          'table',
          { class: 'hs-table hs-delta-table', 'aria-label': 'Delta KPI comparison table with 95% CI' },
          h(
            'thead',
            {},
            h(
              'tr',
              {},
              h('th', { scope: 'col' }, 'Metric (/hr)'),
              h('th', { scope: 'col', class: 'hs-num-col' }, '\u0394'),
              h('th', { scope: 'col', class: 'hs-num-col' }, '95% CI'),
              h('th', { scope: 'col' }, 'Verdict'),
            ),
          ),
          tbody,
        ),
        ...(deltaPilotParts.length > 0 ? [h('div', { class: 'hs-delta-pilot-kpis hs-mono' }, deltaPilotParts.join(' \u00b7 '))] : []),
      ),
    );
  }

  // ---- Tab 5: Interactive H x G Fleet-Mix Risk Matrix --------------------
  function renderMatrixTab() {
    clear(panelMatrix);
    const fm = state.slice?.fleetMatrix;
    const harvards = Array.isArray(fm?.axes?.harvards)
      ? fm.axes.harvards
      : (Array.isArray(fm?.harvards) ? fm.harvards : []);
    const grobs = Array.isArray(fm?.axes?.grobs)
      ? fm.axes.grobs
      : (Array.isArray(fm?.grobs) ? fm.grobs : []);
    const cellList = Array.isArray(fm?.cells)
      ? fm.cells
      : (fm?.cells && typeof fm.cells === 'object' ? Object.values(fm.cells) : []);

    if (!harvards.length || !grobs.length || !cellList.length) {
      panelMatrix.appendChild(
        h('p', { class: 'hs-empty-note' }, state.mode === 'delta'
          ? 'Switch to Map mode to inspect the interactive H \u00d7 G Fleet-Mix Matrix.'
          : 'Fleet-Mix Matrix populates when a multi-mix study campaign is loaded.'),
      );
      return;
    }

    const metricDef = MATRIX_METRICS.find((m) => m.id === state.matrixMetric) ?? MATRIX_METRICS[0];

    if (matrixRadioCleanup) {
      matrixRadioCleanup();
      matrixRadioCleanup = null;
    }
    const metricGroup = h(
      'div',
      { class: 'hs-seg-group', role: 'radiogroup', 'aria-label': 'Fleet matrix metric' },
      MATRIX_METRICS.map((m) => {
        const active = m.id === metricDef.id;
        return h(
          'button',
          {
            type: 'button',
            class: `hs-seg-btn${active ? ' is-active' : ''}`,
            role: 'radio',
            'aria-checked': String(active),
            tabIndex: active ? 0 : -1,
            dataset: { val: m.id },
          },
          m.label,
        );
      }),
    );
    matrixRadioCleanup = wireRadioGroup(metricGroup, {
      onSelect: (radio) => {
        const id = radio.dataset.val;
        if (!id) return;
        state.matrixMetric = id;
        renderMatrixTab();
        const nextChecked = panelMatrix.querySelector(`[role="radio"][data-val="${id}"]`);
        if (nextChecked instanceof HTMLElement) nextChecked.focus({ preventScroll: true });
      },
    });
    const metricBar = h(
      'div',
      { class: 'hs-matrix-bar' },
      metricGroup,
      h('span', { class: 'hs-matrix-hint' }, 'Click any cell to filter map to that H \u00d7 G mix'),
    );

    const cellMap = new Map();
    let maxVal = 0;
    const readCellMetric = (cell) => {
      for (const k of metricDef.keys) {
        const v = readRateVal(cell?.[k]);
        if (Number.isFinite(v)) return v;
      }
      return null;
    };

    for (const c of cellList) {
      if (!c || typeof c !== 'object') continue;
      const ch = c.harvards ?? c.h;
      const cg = c.grobs ?? c.g;
      if (!Number.isFinite(ch) || !Number.isFinite(cg)) continue;
      const key = `${ch}_${cg}`;
      const val = readCellMetric(c);
      cellMap.set(key, { cell: c, val });
      if (Number.isFinite(val) && val > maxVal) maxVal = val;
    }

    const theadRow = h('tr', {}, h('th', { scope: 'col' }, 'H \\ G'));
    for (const g of grobs) {
      theadRow.appendChild(h('th', { scope: 'col', class: 'hs-mono hs-num-col' }, `${g}G`));
    }

    const tbody = h('tbody');
    for (const hv of harvards) {
      const tr = h('tr', {}, h('th', { scope: 'row', class: 'hs-mono' }, `${hv}H`));
      for (const gv of grobs) {
        const entry = cellMap.get(`${hv}_${gv}`);
        if (!entry || !Number.isFinite(entry.val)) {
          tr.appendChild(h('td', { class: 'hs-matrix-empty hs-mono' }, '\u2014'));
          continue;
        }
        const mixId = `${hv}H_${gv}G`;
        const isSelected = state.filter.fleetMix === mixId;
        const pct = maxVal > 0 ? Math.max(8, Math.min(48, Math.round((entry.val / maxVal) * 44))) : 8;
        const btn = h(
          'button',
          {
            type: 'button',
            class: `hs-matrix-cell${isSelected ? ' is-selected' : ''}`,
            'aria-pressed': String(isSelected),
            title: `${hv}H \u00d7 ${gv}G: ${fmtRate(entry.val)} ${metricDef.label} (${fmtHours(entry.cell.hours)})`,
            onclick: () => {
              const nextMix = state.filter.fleetMix === mixId ? 'all' : mixId;
              state.filter.fleetMix = nextMix;
              if (sliceSelects.fleetMix) {
                const hasOpt = [...sliceSelects.fleetMix.options].some((o) => o.value === nextMix);
                if (hasOpt) sliceSelects.fleetMix.value = nextMix;
              }
              state.selectedClusterRank = null;
              state.selectedEvent = null;
              syncFilterBadge();
              requestSliceQuery();
            },
          },
          h('strong', { class: 'hs-mono' }, fmtRate(entry.val)),
          h('span', { class: 'hs-mono hs-matrix-sub' }, `${Math.round(entry.cell.hours || 0)}h`),
        );
        btn.style.background = `color-mix(in srgb, ${metricDef.accent} ${pct}%, transparent)`;
        tr.appendChild(h('td', { class: 'hs-matrix-td' }, btn));
      }
      tbody.appendChild(tr);
    }

    panelMatrix.appendChild(
      h(
        'div',
        { class: 'hs-matrix-wrap' },
        metricBar,
        h('table', { class: 'hs-table hs-matrix-table', 'aria-label': 'Fleet-Mix H by G risk matrix' }, h('thead', {}, theadRow), tbody),
      ),
    );
  }

  return {
    renderKpiStrip,
    renderRunsTab,
    renderDeltaTab,
    renderMatrixTab,
    dispose() {
      if (deltaRadioCleanup) {
        try { deltaRadioCleanup(); } catch { /* ignore */ }
        deltaRadioCleanup = null;
      }
      if (matrixRadioCleanup) {
        try { matrixRadioCleanup(); } catch { /* ignore */ }
        matrixRadioCleanup = null;
      }
      expandedRunDetails.clear();
      renamingRunId = null;
    },
  };
}
