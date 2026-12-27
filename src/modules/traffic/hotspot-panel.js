// Flagship Hot-Spot Analysis Workspace UI orchestrator for Traffic Pattern Sim (TR-227, PR 2 BUG-08 Overhaul, Step 5k.2 PR 2B).
// Plain ES module, zero external libraries, safe h()/clear()/textContent DOM only,
// scheduler-backed inset refresh via injected app.scheduler timers.
// Coordinates the 4-run Multi-Run Comparison Shelf, worker-side .hotspot.json/.gz loading/slicing/export,
// slim single-row Map Ribbon + Filters popover (with A3-10 Pattern Zone), and the modular sub-controllers:
//   - hotspot-panel-format.js (pure formatters, labelers, KPI normalization & delta preset resolution)
//   - hotspot-panel-kpis.js (KPI strip, Runs shelf cards, Delta CRN/Welch 95% CIs, H x G Fleet-Mix Matrix)
//   - hotspot-panel-vert.js (two-corridor Vertical Profile Canvas 2D renderer & interactive Vert tab)
//   - hotspot-panel-sweep.js (Quick Browser Sweep native <dialog> & parallel worker pool)
//   - hotspot-panel-replay.js (Top-N stacked cluster cards, inline event inspector & Live Replay HUD pill)

import { h, clear } from '../../ui-kit/dom.js';
import { createTabs, wireRadioGroup } from '../../ui-kit/tabs.js';
import { createHotSpotOverlay } from './hotspot-overlay.js';
import {
  ALTITUDE_BANDS,
  MAX_SHELF_RUNS,
  UI_TIERS,
  PATTERN_ZONES,
  DELTA_PRESETS,
  INSPECTOR_TABS,
  CLEAN_BASELINE_PRESET,
} from './hotspot-schema.js';
import {
  DEFAULT_OPACITY_PCT,
  SLICE_DEFS,
  clampNum,
  fmtInt,
  fmtHours,
  formatWindLabel,
  formatFleetMixLabel,
  formatTowerLabel,
  formatTempTagLabel,
  formatErrorLabel,
  formatPilotProfileLabel,
  plainErrorText,
  resolvePresetAvailability,
  buildActiveTiersPayload,
} from './hotspot-panel-format.js';
import { createHotSpotKpiViews } from './hotspot-panel-kpis.js';
import { createVerticalTabController } from './hotspot-panel-vert.js';
import { createSweepController, createShelfIoController } from './hotspot-panel-sweep.js';
import { createReplayAndTopNController } from './hotspot-panel-replay.js';

/**
 * Creates the Hot-Spot Analysis Workspace across Traffic's Setup launcher, Right-Side Inspector,
 * slim 2D Map Ribbon + Filters Popover, and bottom-center Live Replay HUD Pill.
 */
/** @param {Record<string, any>} [options] */
export function createHotSpotWorkspace({
  sidebarHost,
  rightInspectorHost,
  mapWrap,
  timers,
  setRightMode,
  getRightMode,
  setHotSpotWide,
  onHotSpotUiChange,
  getCurrentWind,
  getActiveDesigns,
  onApplyDesigns,
  getViewMode,
  ensure2dView,
  fitMapBounds,
  requestMapDraw,
  onApplyReplay,
  onSwitchReplayView,
  onSeekReplay,
  pauseClock,
  onRestoreNormal,
  onToast,
  listen = null,
} = {}) {
  const overlay = createHotSpotOverlay();

  // ---- Lifecycle & Worker State ------------------------------------------
  let disposed = false;
  let dataWorker = null;
  let nextReqId = 1;
  const pending = new Map();
  let querySeq = 0;

  const datasetDesignsByRunId = new Map();

  // ---- Workspace Application State ---------------------------------------
  const state = {
    shelf: {
      maxRuns: MAX_SHELF_RUNS,
      activeId: null,
      compareAId: null,
      compareBId: null,
      runs: [],
    },
    meta: null,
    loadingFile: false,
    errorText: '',

    inspectorOpen: typeof getRightMode === 'function' ? getRightMode() === 'hotspot' : false,
    overlayVisible: false,
    viewMode: typeof getViewMode === 'function' ? getViewMode() : '2d',
    opacityPct: DEFAULT_OPACITY_PCT,
    gridKind: 'full', // 'full' | 'zoom'
    mode: 'map', // 'map' | 'delta'
    spatialMode: 'cpa', // 'trigger' | 'cpa' | 'flow'
    spatialUserOverride: false,
    deltaPreset: 'tower_on_minus_off',

    activeTiers: { red: true, purple: true, yellow: false, green: false },
    includeRunwayBusy: false,
    showPausedAircraft: false,
    filterPopoverOpen: false,
    filter: {
      fleetMix: 'all',
      wind: 'all',
      towerMode: 'all',
      tempTag: 'all',
      errorProfile: 'all',
      pilotProfile: 'all',
      pairClass: 'all',
      altBand: 'all',
      patternZone: 'all',
    },

    slice: null,
    activeTab: 'runs', // 'runs' | 'topn' | 'delta' | 'vertical' | 'matrix'
    matrixMetric: 'nmac',

    selectedClusterRank: null,
    selectedExampleIdx: 0,
    selectedEvent: null,
  };

  function activeShelfRun() {
    return state.shelf.runs.find((r) => r.id === state.shelf.activeId) ?? null;
  }

  function hasValidShelfPair() {
    return Boolean(
      state.shelf.compareAId
      && state.shelf.compareBId
      && state.shelf.compareAId !== state.shelf.compareBId
      && state.shelf.runs.some((r) => r.id === state.shelf.compareAId)
      && state.shelf.runs.some((r) => r.id === state.shelf.compareBId),
    );
  }

  function activeSliceClusters() {
    const s = state.slice;
    if (Array.isArray(s?.clusters)) return s.clusters;
    if (Array.isArray(s?.clustersA)) return s.clustersA;
    return [];
  }

  function activeSliceCollisions() {
    const s = state.slice;
    if (Array.isArray(s?.collisions)) return s.collisions;
    if (Array.isArray(s?.collisionsA)) return s.collisionsA;
    return [];
  }

  // ---- Data Worker RPC Layer ---------------------------------------------
  function ensureDataWorker() {
    if (disposed) throw new Error('Hot-Spot workspace has been closed.');
    if (dataWorker) return dataWorker;
    dataWorker = new Worker(new URL('./hotspot-worker.js', import.meta.url), { type: 'module' });
    dataWorker.addEventListener('message', (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'progress') return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok === false) {
        entry.reject(new Error(plainErrorText(msg.error, 'Worker request failed.')));
      } else {
        entry.resolve(msg);
      }
    });
    dataWorker.addEventListener('error', (ev) => {
      const err = new Error(plainErrorText(ev?.message, 'Hot-Spot worker encountered an error.'));
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
      try { dataWorker?.terminate(); } catch { /* ignore */ }
      dataWorker = null;
    });
    return dataWorker;
  }

  function workerRequest(type, payload = {}, transfer = []) {
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = ensureDataWorker();
      } catch (err) {
        reject(err);
        return;
      }
      const id = nextReqId++;
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, type, ...payload }, transfer);
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  // ---- Shared File Input & Error / Toast Helpers -------------------------
  const fileInput = h('input', {
    type: 'file',
    class: 'visually-hidden',
    tabIndex: -1,
    accept: '.json,.gz,.hotspot.json,.hotspot.json.gz',
    multiple: true,
    'aria-label': 'Add hot-spot JSON or gzip files to Comparison Shelf',
  });

  const sidebarErrorEl = h('p', { class: 'hs-error', role: 'alert', hidden: true });
  const rightErrorEl = h('p', { class: 'hs-error', role: 'alert', hidden: true });

  function setError(msg) {
    state.errorText = msg ? plainErrorText(msg) : '';
    sidebarErrorEl.textContent = state.errorText;
    sidebarErrorEl.hidden = !state.errorText;
    rightErrorEl.textContent = state.errorText;
    rightErrorEl.hidden = !state.errorText;
  }

  function notify(msg) {
    if (msg && typeof onToast === 'function') onToast(msg);
  }

  // ---- Surface 1: Compact Left Setup Launcher (inside sidebarHost) -------
  const sidebarStatusEl = h('p', { class: 'hs-status', role: 'status' }, 'No campaigns on Shelf. Open Inspector to load or sweep.');
  const btnOpenInspector = h(
    'button',
    { type: 'button', class: 'hs-btn hs-btn-primary hs-btn-full' },
    'Open Hot-Spot Inspector \u2192',
  );
  const btnSidebarOverlay = h(
    'button',
    { type: 'button', class: 'hs-btn hs-btn-full', 'aria-pressed': 'false', disabled: true },
    'Show on 2D Map',
  );
  const sidebarDropCard = h(
    'section',
    { class: 'hs-card', 'aria-label': 'Hot-Spot Analysis quick launcher' },
    h('h3', { class: 'hs-card-title' }, 'Hot-Spot Workspace'),
    sidebarStatusEl,
    sidebarErrorEl,
    btnOpenInspector,
    btnSidebarOverlay,
    h('p', { class: 'hs-drop-hint' }, 'Drop .hotspot.json / .gz here or manage up to 4 runs in the Right Inspector.'),
  );
  const sidebarRoot = h('div', { class: 'hs-sidebar' }, sidebarDropCard);
  if (sidebarHost) {
    clear(sidebarHost);
    sidebarHost.appendChild(sidebarRoot);
  }

  // ---- Surface 2: Slim Single-Row Map Ribbon + Filters Popover -----------
  const tierButtons = new Map();
  const tierCountBadges = new Map();
  const tierGroup = h(
    'div',
    { class: 'hs-tier-group', role: 'group', 'aria-label': '4-Color OODA severity tiers' },
    UI_TIERS.map((t) => {
      const badge = h('span', { class: 'hs-pill-count hs-mono' }, '0');
      tierCountBadges.set(t.id, badge);
      const btn = h(
        'button',
        {
          type: 'button',
          class: `hs-tier-pill ${t.cls}`,
          'aria-pressed': String(state.activeTiers[t.id]),
          title: `Toggle ${t.label} layer`,
        },
        h('span', { class: 'hs-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'hs-pill-label' }, t.shortLabel),
        badge,
      );
      btn.addEventListener('click', () => onToggleTier(t.id));
      tierButtons.set(t.id, btn);
      return btn;
    }),
  );

  const modeButtons = new Map();
  const modeGroup = h(
    'div',
    { class: 'hs-seg-group', role: 'radiogroup', 'aria-label': 'Analysis mode' },
    [
      ['map', 'Map'],
      ['delta', 'Delta'],
    ].map(([id, label]) => {
      const active = state.mode === id;
      const btn = h(
        'button',
        {
          type: 'button',
          class: `hs-seg-btn${active ? ' is-active' : ''}`,
          role: 'radio',
          'aria-checked': String(active),
          tabIndex: active ? 0 : -1,
          dataset: { val: id },
        },
        label,
      );
      modeButtons.set(id, btn);
      return btn;
    }),
  );

  const spatialButtons = new Map();
  const spatialGroup = h(
    'div',
    { class: 'hs-seg-group', role: 'radiogroup', 'aria-label': 'Spatial plot mode' },
    [
      ['trigger', 'Trigger', 'Plot where the pilot or controller decision began'],
      ['cpa', 'CPA', 'Plot closest point of approach'],
      ['flow', 'Flow', 'Plot Top-8 Trigger to CPA migration arrows'],
    ].map(([id, label, tip]) => {
      const active = state.spatialMode === id;
      const btn = h(
        'button',
        {
          type: 'button',
          class: `hs-seg-btn${active ? ' is-active' : ''}`,
          role: 'radio',
          'aria-checked': String(active),
          tabIndex: active ? 0 : -1,
          dataset: { val: id },
          title: tip,
        },
        label,
      );
      spatialButtons.set(id, btn);
      return btn;
    }),
  );

  const filterBadgeEl = h('span', { class: 'hs-filter-badge hs-mono', hidden: true }, '0');
  const btnFilters = h(
    'button',
    {
      type: 'button',
      class: 'hs-filter-btn',
      'aria-expanded': 'false',
      'aria-controls': 'hs-filters-popover',
      title: 'Slice filters, Pattern Zone (A3-10), and map display controls',
    },
    h('span', {}, 'Filters \u25be'),
    filterBadgeEl,
  );

  const btnCloseOverlay = h(
    'button',
    { type: 'button', class: 'hs-close-pill', 'aria-label': 'Hide Hot-Spot Overlay', title: 'Hide Hot-Spot Overlay' },
    '\u2715',
  );

  const ribbonEl = h(
    'div',
    { class: 'hs-ribbon' },
    tierGroup,
    h('div', { class: 'hs-ribbon-controls' }, modeGroup, spatialGroup, btnFilters, btnCloseOverlay),
  );

  // Filters Popover
  const sliceSelects = {};
  const sliceFieldWraps = {};
  const popoverGrid = h('div', { class: 'hs-popover-grid' });
  for (const def of SLICE_DEFS) {
    const sel = h('select', { class: 'hs-select', 'aria-label': def.aria }, h('option', { value: 'all' }, 'All'));
    sel.addEventListener('change', () => {
      state.filter[def.key] = sel.value;
      state.selectedClusterRank = null;
      state.selectedEvent = null;
      syncFilterBadge();
      requestSliceQuery();
    });
    const wrap = h('div', { class: 'hs-field hs-slice-field' }, h('span', { class: 'hs-field-label' }, def.label), sel);
    sliceSelects[def.key] = sel;
    sliceFieldWraps[def.key] = wrap;
    popoverGrid.appendChild(wrap);
  }

  // A3-10 Pattern Zone segmented control inside Filters Popover
  const zoneButtons = new Map();
  const zoneSegGroup = h(
    'div',
    { class: 'hs-seg-group', role: 'radiogroup', 'aria-label': 'Pattern Zone filter (A3-10)' },
    PATTERN_ZONES.map((z) => {
      const active = state.filter.patternZone === z.id;
      const btn = h(
        'button',
        {
          type: 'button',
          class: `hs-seg-btn${active ? ' is-active' : ''}`,
          role: 'radio',
          'aria-checked': String(active),
          tabIndex: active ? 0 : -1,
          dataset: { val: z.id },
        },
        z.label,
      );
      zoneButtons.set(z.id, btn);
      return btn;
    }),
  );
  popoverGrid.appendChild(
    h('div', { class: 'hs-field hs-span-2' }, h('span', { class: 'hs-field-label' }, 'Pattern Zone (A3-10)'), zoneSegGroup),
  );

  const chkRwyBusy = h('input', { id: 'hs-rwy-busy', type: 'checkbox', checked: false });
  const chkShowPaused = h('input', { id: 'hs-show-paused', type: 'checkbox', checked: false });

  const opacityOut = h('span', { class: 'hs-mono hs-slider-val' }, `${DEFAULT_OPACITY_PCT}%`);
  const opacitySlider = h('input', {
    id: 'hs-opacity-range',
    type: 'range',
    min: '30',
    max: '100',
    step: '1',
    value: String(DEFAULT_OPACITY_PCT),
    'aria-label': 'Heat map overlay opacity',
  });

  const btnDomainFull = h(
    'button',
    { type: 'button', class: 'hs-seg-btn is-active', role: 'radio', 'aria-checked': 'true', tabIndex: 0, dataset: { val: 'full' } },
    'Full Pattern',
  );
  const btnDomainZoom = h(
    'button',
    { type: 'button', class: 'hs-seg-btn', role: 'radio', 'aria-checked': 'false', tabIndex: -1, dataset: { val: 'zoom' } },
    'Inner Circuit Zoom',
  );
  const domainGroup = h(
    'div',
    { class: 'hs-seg-group hs-seg-full', role: 'radiogroup', 'aria-label': 'Spatial grid domain' },
    btnDomainFull,
    btnDomainZoom,
  );

  const btnResetFilters = h('button', { type: 'button', class: 'hs-link-btn' }, 'Reset All');
  const btnClosePopover = h(
    'button',
    { type: 'button', class: 'hs-icon-btn', 'aria-label': 'Close filters popover', title: 'Close filters' },
    '\u2715',
  );

  const filtersPopover = h(
    'div',
    { id: 'hs-filters-popover', class: 'hs-filters-popover', role: 'dialog', 'aria-label': 'Hot-Spot slice filters and display', hidden: true },
    h(
      'div',
      { class: 'hs-popover-head' },
      h('span', {}, 'Slice Filters & Display'),
      h('div', { class: 'hs-run-actions' }, btnResetFilters, btnClosePopover),
    ),
    popoverGrid,
    h(
      'div',
      { class: 'hs-popover-toggles' },
      h(
        'label',
        { class: 'hs-check-row', for: 'hs-rwy-busy', title: 'Include runway-busy full-stop low approaches in Green Routine' },
        chkRwyBusy,
        h('span', {}, 'Include RwyBusy'),
      ),
      h(
        'label',
        { class: 'hs-check-row', for: 'hs-show-paused', title: 'Show paused live circuit aircraft underneath static heat map' },
        chkShowPaused,
        h('span', {}, 'Show paused aircraft'),
      ),
    ),
    h(
      'div',
      { class: 'hs-slider-row' },
      h('label', { for: 'hs-opacity-range', class: 'hs-field-label' }, 'Opacity'),
      opacitySlider,
      opacityOut,
    ),
    domainGroup,
  );

  const ribbonWrap = h(
    'div',
    { class: 'hs-ribbon-wrap', role: 'region', 'aria-label': 'Hot-Spot map controls', hidden: true },
    ribbonEl,
    filtersPopover,
  );

  // ---- Surface 3: Tabbed Right-Side Inspector (via ui-kit/tabs.js) -------
  const kpiStrip = h('div', { class: 'hs-kpi-strip', 'aria-live': 'polite' });

  const panelRuns = h('div', { id: 'hs-tabpanel-runs', class: 'hs-tabpanel' });
  const panelTopN = h('div', { id: 'hs-tabpanel-topn', class: 'hs-tabpanel' });
  const panelDelta = h('div', { id: 'hs-tabpanel-delta', class: 'hs-tabpanel' });
  const panelVertical = h('div', { id: 'hs-tabpanel-vertical', class: 'hs-tabpanel' });
  const panelMatrix = h('div', { id: 'hs-tabpanel-matrix', class: 'hs-tabpanel' });

  const panelByTabId = {
    runs: panelRuns,
    topn: panelTopN,
    delta: panelDelta,
    vertical: panelVertical,
    matrix: panelMatrix,
  };

  const inspectorTabs = createTabs({
    label: 'Hot-Spot Inspector tabs',
    className: 'hs-tablist',
    activeId: state.activeTab,
    items: INSPECTOR_TABS.map((t) => ({
      id: t.id,
      label: t.label,
      panel: panelByTabId[t.id],
    })),
    onChange: (id) => setActiveTab(id),
  });
  const tabList = inspectorTabs.tablist;

  // Persistent Shelf Dropzone + dynamic list container inside Runs Tab
  const btnLoadCleanBaseline = h(
    'button',
    {
      type: 'button',
      class: 'hs-btn hs-btn-primary hs-btn-compact hs-btn-full',
      title: `Load the ${CLEAN_BASELINE_PRESET.label} study (.gz) on demand`,
    },
    `Load ${CLEAN_BASELINE_PRESET.label}`,
  );
  const btnAddShelfFile = h('button', { type: 'button', class: 'hs-btn hs-btn-compact' }, '+ Add .hotspot.json / .gz');
  const btnExportActive = h('button', { type: 'button', class: 'hs-btn hs-btn-compact', disabled: true }, 'Export JSON');
  const btnRunsOverlayToggle = h('button', { type: 'button', class: 'hs-btn hs-btn-compact', disabled: true }, 'Show Overlay');
  const shelfDropHint = h('p', { class: 'hs-drop-hint' }, `Drop up to ${MAX_SHELF_RUNS} .hotspot.json or .gz files here (0 / ${MAX_SHELF_RUNS} loaded)`);
  const shelfDropZone = h(
    'div',
    { class: 'hs-dropzone', 'aria-label': 'Drop .hotspot.json or .gz files onto Comparison Shelf' },
    btnLoadCleanBaseline,
    h('div', { class: 'hs-btn-row' }, btnAddShelfFile, btnExportActive, btnRunsOverlayToggle),
    shelfDropHint,
  );
  const shelfDesignStatusEl = h('p', { class: 'hs-status', role: 'status', hidden: true });
  const shelfDynamicWrap = h('div', { class: 'hs-shelf-list' });

  // ---- Modular Sub-Controllers -------------------------------------------
  const isDisposed = () => disposed;

  const sweepCtrl = createSweepController({
    state,
    isDisposed,
    workerRequest,
    getCurrentWind,
    getActiveDesigns,
    datasetDesignsByRunId,
    setError,
    notify,
    syncVisibility,
    syncZoneButtons,
    applyShelfAndMeta,
    setOverlayVisible,
    requestSliceQuery,
  });

  let kpiViews;

  const shelfIo = createShelfIoController({
    state,
    timers,
    isDisposed,
    isSweepRunning: () => sweepCtrl.isRunning(),
    workerRequest,
    datasetDesignsByRunId,
    extractRunDesigns,
    activeShelfRun,
    hasValidShelfPair,
    invalidateSliceQueries: () => { ++querySeq; },
    sidebarStatusEl,
    shelfDesignStatusEl,
    btnExportActive,
    setError,
    notify,
    setRightMode,
    setOverlayVisible,
    syncVisibility,
    syncZoneButtons,
    syncSidebarSummary,
    applyShelfAndMeta,
    renderKpiStrip: () => kpiViews.renderKpiStrip(),
    renderActiveTab,
    pushOverlayState,
    requestSliceQuery,
  });

  kpiViews = createHotSpotKpiViews({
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
    onSelectShelfRun: (runId) => shelfIo.handleSelectShelfRun(runId),
    onRenameShelfRun: (runId, label) => shelfIo.handleRenameShelfRun(runId, label),
    onAssignCompareSlot: (runId, slot) => shelfIo.handleAssignCompareSlot(runId, slot),
    onRemoveShelfRun: (runId) => shelfIo.handleRemoveShelfRun(runId),
    setAnalysisMode,
    setOverlayVisible,
    setActiveTab,
    syncFilterBadge,
    requestSliceQuery,
  });

  let vertTab;

  const replayUi = createReplayAndTopNController({
    state,
    panelTopN,
    isDisposed,
    hasDataWorker: () => Boolean(dataWorker),
    workerRequest,
    datasetDesignsByRunId,
    hasValidShelfPair,
    getActiveDesigns,
    activeSliceClusters,
    setError,
    notify,
    syncVisibility,
    pushOverlayState,
    clearVertExpandedForReplay: () => vertTab.clearExpandedForReplay(),
    renderVerticalPocketCard: () => vertTab.renderPocketCard(),
    setRightMode,
    setOverlayVisible,
    ensure2dView,
    pauseClock,
    onApplyReplay,
    onSwitchReplayView,
    onSeekReplay,
    onRestoreNormal,
  });

  vertTab = createVerticalTabController({
    panelVertical,
    state,
    timers,
    overlay,
    isDisposed,
    setHotSpotWide,
    requestMapDraw,
    getActiveDesigns,
    datasetDesignsByRunId,
    hasValidShelfPair,
    hasActiveReplay: () => replayUi.hasActiveReplay(),
    activeSliceClusters,
    activeSliceCollisions,
    buildEncounterDetailNodes: (item, cl) => replayUi.buildEncounterDetailNodes(item, cl),
    getReplayProgBox: () => replayUi.replayProgBox,
    pushOverlayState,
  });

  panelRuns.append(shelfDropZone, sweepCtrl.launchButton, sweepCtrl.progressBox, shelfDesignStatusEl, shelfDynamicWrap);

  const rightBody = h('div', { class: 'hs-right-body' }, panelRuns, panelTopN, panelDelta, panelVertical, panelMatrix);
  const rightDrawer = h(
    'div',
    { class: 'hs-right-drawer', role: 'region', 'aria-label': 'Hot-Spot Inspector workspace' },
    fileInput,
    sweepCtrl.dialogElement,
    kpiStrip,
    rightErrorEl,
    tabList,
    rightBody,
  );
  if (rightInspectorHost) {
    clear(rightInspectorHost);
    rightInspectorHost.appendChild(rightDrawer);
  }

  if (mapWrap) {
    mapWrap.append(ribbonWrap, replayUi.replayBanner);
  }

  // ---- Scheduler-Backed Inset Measurement --------------------------------
  let chromeResizeObserver = null;
  let cancelInsetTimer = null;

  function scheduleInsetRefresh() {
    if (disposed || cancelInsetTimer) return;
    const run = () => {
      cancelInsetTimer = null;
      if (!disposed && state.overlayVisible && state.viewMode === '2d' && state.meta) {
        pushOverlayState();
      }
    };
    if (timers && typeof timers.after === 'function') {
      cancelInsetTimer = timers.after(0, run);
    } else {
      const id = setTimeout(run, 0);
      cancelInsetTimer = () => clearTimeout(id);
    }
  }

  function measureOverlayInsets() {
    if (!mapWrap || typeof mapWrap.getBoundingClientRect !== 'function') {
      return { leftInsetPx: 12, rightInsetPx: 12, topInsetPx: 64, bottomInsetPx: 24 };
    }
    const mr = mapWrap.getBoundingClientRect();
    if (!(mr.width > 0 && mr.height > 0)) {
      return { leftInsetPx: 12, rightInsetPx: 12, topInsetPx: 64, bottomInsetPx: 24 };
    }
    let leftInsetPx = 12;
    let rightInsetPx = 12;
    let topInsetPx = 12;
    const bottomInsetPx = 24;
    const trafficRoot = mapWrap.closest?.('.traffic');
    if (trafficRoot) {
      const pb = trafficRoot.querySelector('.traffic-bar');
      if (pb) {
        const pr = pb.getBoundingClientRect();
        if (pr.height > 0 && pr.top >= mr.top - 4 && pr.bottom < mr.bottom && pr.bottom > mr.top) {
          const clearTop = Math.round(pr.bottom - mr.top) + 6;
          mapWrap.style.setProperty('--hs-topbar-top', `${clearTop}px`);
          topInsetPx = Math.max(topInsetPx, clearTop + 6);
        } else {
          mapWrap.style.removeProperty('--hs-topbar-top');
        }
      }
      const leftCol = trafficRoot.querySelector('.traffic-col-routes');
      if (leftCol && !leftCol.classList.contains('is-collapsed')) {
        const lr = leftCol.getBoundingClientRect();
        if (lr.width > 0 && lr.right > mr.left && lr.left < mr.left + mr.width * 0.5 && lr.bottom > mr.top && lr.top < mr.bottom) {
          leftInsetPx = Math.max(leftInsetPx, Math.round(lr.right - mr.left) + 12);
        }
      }
      const rightCol = trafficRoot.querySelector('.traffic-col-aircraft');
      if (rightCol && !rightCol.classList.contains('is-collapsed')) {
        const rr = rightCol.getBoundingClientRect();
        if (rr.width > 0 && rr.left < mr.right && rr.right > mr.right - mr.width * 0.5 && rr.bottom > mr.top && rr.top < mr.bottom) {
          rightInsetPx = Math.max(rightInsetPx, Math.round(mr.right - rr.left) + 12);
        }
      }
    }
    // Measure ONLY the slim .hs-ribbon (never the transient .hs-filters-popover) so callouts never jump
    if (!ribbonWrap.hidden) {
      const rr = ribbonEl.getBoundingClientRect();
      if (rr.height > 0 && rr.bottom > mr.top) {
        topInsetPx = Math.max(topInsetPx, Math.round(rr.bottom - mr.top) + 10);
      }
    }
    return { leftInsetPx, rightInsetPx, topInsetPx, bottomInsetPx };
  }

  if (typeof ResizeObserver === 'function') {
    chromeResizeObserver = new ResizeObserver(() => scheduleInsetRefresh());
    chromeResizeObserver.observe(ribbonEl);
    if (mapWrap) chromeResizeObserver.observe(mapWrap);
    const pbObs = mapWrap?.closest?.('.traffic')?.querySelector?.('.traffic-bar');
    if (pbObs) chromeResizeObserver.observe(pbObs);
    const leftColObs = mapWrap?.closest?.('.traffic')?.querySelector?.('.traffic-col-routes');
    if (leftColObs) chromeResizeObserver.observe(leftColObs);
    const rightColObs = mapWrap?.closest?.('.traffic')?.querySelector?.('.traffic-col-aircraft');
    if (rightColObs) chromeResizeObserver.observe(rightColObs);
  }

  // ---- UI Synchronization Functions --------------------------------------
  function countActiveFilters() {
    let n = 0;
    const activeContrastFacet = state.mode === 'delta'
      ? (DELTA_PRESETS.find((d) => d.id === state.deltaPreset)?.contrastFacet ?? null)
      : null;
    for (const def of SLICE_DEFS) {
      if (activeContrastFacet === def.key || (activeContrastFacet === 'errorProfile' && def.key === 'pilotProfile')) continue;
      if (state.filter[def.key] && state.filter[def.key] !== 'all') n++;
    }
    if (state.filter.patternZone !== 'all') n++;
    if (state.includeRunwayBusy) n++;
    if (state.gridKind !== 'full') n++;
    if (state.showPausedAircraft) n++;
    return n;
  }

  function syncFilterBadge() {
    const n = countActiveFilters();
    filterBadgeEl.textContent = String(n);
    filterBadgeEl.hidden = n === 0;
    btnFilters.classList.toggle('has-active', n > 0);
  }

  function setFilterPopoverOpen(open) {
    const next = Boolean(open) && !ribbonWrap.hidden;
    state.filterPopoverOpen = next;
    filtersPopover.hidden = !next;
    btnFilters.classList.toggle('is-open', next);
    btnFilters.setAttribute('aria-expanded', String(next));
  }

  function syncVisibility() {
    const show2dChrome = state.overlayVisible && state.viewMode === '2d' && Boolean(state.meta);
    ribbonWrap.hidden = !show2dChrome;
    if (!show2dChrome && state.filterPopoverOpen) {
      setFilterPopoverOpen(false);
    }

    replayUi.syncBanner();

    const hasData = Boolean(state.meta);
    const sweepActive = sweepCtrl.isRunning();
    btnSidebarOverlay.textContent = state.overlayVisible ? 'Hide Overlay' : 'Show on 2D Map';
    btnSidebarOverlay.setAttribute('aria-pressed', String(state.overlayVisible));
    btnSidebarOverlay.disabled = !hasData;

    btnRunsOverlayToggle.textContent = state.overlayVisible ? 'Hide Overlay' : 'Show Overlay';
    btnRunsOverlayToggle.setAttribute('aria-pressed', String(state.overlayVisible));
    btnRunsOverlayToggle.disabled = !hasData;
    btnExportActive.disabled = !hasData;

    const full = state.shelf.runs.length >= MAX_SHELF_RUNS;
    const existingBaseline = shelfIo.findCleanBaselineOnShelf();
    if (shelfIo.isLoadingBaseline()) {
      btnLoadCleanBaseline.textContent = 'Loading\u2026';
      btnLoadCleanBaseline.disabled = true;
    } else if (existingBaseline) {
      btnLoadCleanBaseline.textContent = existingBaseline.isActive
        ? `${CLEAN_BASELINE_PRESET.label} \u2713`
        : `Select ${CLEAN_BASELINE_PRESET.label}`;
      btnLoadCleanBaseline.disabled = state.loadingFile || sweepActive;
    } else {
      btnLoadCleanBaseline.textContent = `Load ${CLEAN_BASELINE_PRESET.label}`;
      btnLoadCleanBaseline.disabled = state.loadingFile || sweepActive || full;
    }
    btnAddShelfFile.disabled = state.loadingFile || sweepActive || full;
    sweepCtrl.syncDisabled(sweepActive || state.loadingFile || full);
    shelfDropHint.textContent = full
      ? `Shelf full (${MAX_SHELF_RUNS} / ${MAX_SHELF_RUNS}). Remove a run before adding another.`
      : `Drop .hotspot.json or .gz files here (${state.shelf.runs.length} / ${MAX_SHELF_RUNS} loaded)`;

    onHotSpotUiChange?.();
  }

  function syncTierButtons() {
    for (const t of UI_TIERS) {
      const btn = tierButtons.get(t.id);
      if (btn) btn.setAttribute('aria-pressed', String(Boolean(state.activeTiers[t.id])));
    }
    chkRwyBusy.checked = Boolean(state.includeRunwayBusy);
    chkShowPaused.checked = Boolean(state.showPausedAircraft);
  }

  function syncSpatialButtons() {
    for (const [id, btn] of spatialButtons.entries()) {
      const active = state.spatialMode === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
  }

  function syncZoneButtons() {
    for (const [id, btn] of zoneButtons.entries()) {
      const active = state.filter.patternZone === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
  }

  function syncDomainButtons() {
    const isFull = state.gridKind === 'full';
    btnDomainFull.classList.toggle('is-active', isFull);
    btnDomainFull.setAttribute('aria-checked', String(isFull));
    btnDomainFull.tabIndex = isFull ? 0 : -1;
    btnDomainZoom.classList.toggle('is-active', !isFull);
    btnDomainZoom.setAttribute('aria-checked', String(!isFull));
    btnDomainZoom.tabIndex = !isFull ? 0 : -1;
  }

  function syncModeButtons() {
    const availMap = resolvePresetAvailability(state.meta, state.shelf);
    const anyDeltaAvail = [...availMap.values()].some((v) => v.available);
    if (state.mode === 'delta' && !anyDeltaAvail) {
      state.mode = 'map';
    }
    const deltaBtn = modeButtons.get('delta');
    if (deltaBtn) {
      deltaBtn.disabled = !anyDeltaAvail;
      deltaBtn.title = anyDeltaAvail
        ? 'Compare paired or cross-run Delta'
        : 'Load a multi-arm study or two Shelf runs to compare deltas';
    }
    for (const [id, btn] of modeButtons.entries()) {
      const active = state.mode === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
      btn.tabIndex = active ? 0 : -1;
    }

    const activeContrastFacet = state.mode === 'delta'
      ? (DELTA_PRESETS.find((d) => d.id === state.deltaPreset)?.contrastFacet ?? null)
      : null;
    const tempCount = state.meta?.facets?.tempTags?.length ?? 0;
    for (const def of SLICE_DEFS) {
      const wrap = sliceFieldWraps[def.key];
      if (!wrap) continue;
      const hiddenForSingleTemp = def.key === 'tempTag' && tempCount <= 1;
      wrap.hidden = hiddenForSingleTemp || (
        state.mode === 'delta'
        && (activeContrastFacet === def.key || (activeContrastFacet === 'errorProfile' && def.key === 'pilotProfile'))
      );
    }
    syncFilterBadge();
  }

  function populateFacets(meta) {
    const facets = meta?.facets ?? {};
    const facetArrays = {
      fleetMix: facets.fleetMixes ?? [],
      wind: facets.winds ?? [],
      towerMode: facets.towerModes ?? [],
      tempTag: facets.tempTags ?? [],
      errorProfile: facets.errorProfiles ?? [],
      pilotProfile: facets.pilotProfiles ?? [],
      pairClass: facets.pairClasses ?? [],
      altBand: facets.altBands ?? ALTITUDE_BANDS,
    };

    for (const def of SLICE_DEFS) {
      const sel = sliceSelects[def.key];
      const values = Array.isArray(facetArrays[def.key]) ? facetArrays[def.key] : [];
      const currentVal = state.filter[def.key];
      clear(sel);
      sel.appendChild(h('option', { value: 'all' }, 'All'));
      const validIds = [];
      for (const v of values) {
        const strVal = (v && typeof v === 'object') ? String(v.id ?? '') : String(v);
        if (!strVal) continue;
        validIds.push(strVal);
        const label = def.fmt(strVal) || (v && typeof v === 'object' && v.label ? String(v.label) : strVal);
        sel.appendChild(h('option', { value: strVal }, label));
      }
      if (currentVal !== 'all' && validIds.includes(currentVal)) {
        sel.value = currentVal;
      } else {
        state.filter[def.key] = 'all';
        sel.value = 'all';
      }
    }
    syncFilterBadge();
  }

  function syncSidebarSummary() {
    const active = activeShelfRun();
    const count = state.shelf.runs.length;
    if (!state.meta || count === 0) {
      sidebarStatusEl.textContent = 'No campaigns on Shelf. Open Inspector to load or sweep.';
      return;
    }
    const label = active?.label || state.meta.designLabel || state.meta.fileName || 'Campaign';
    const parts = [label, fmtHours(state.meta.totalMeasuredHours), `${fmtInt(state.meta.totalEvents)} events`, `${count}/${MAX_SHELF_RUNS} Shelf`];
    if (state.meta.droppedInvalidEvents > 0) {
      parts.push(`${fmtInt(state.meta.droppedInvalidEvents)} invalid skipped`);
    }
    sidebarStatusEl.textContent = parts.join(' \u00b7 ');
  }

  function extractRunDesigns(meta) {
    if (!meta || typeof meta !== 'object') return null;
    const d = meta.designs && typeof meta.designs === 'object' ? meta.designs : null;
    const p = d?.policy ?? meta.policy ?? null;
    if (!d && !p) return null;
    return {
      astraDesign: d?.astraDesign ?? null,
      harvardDesign: d?.harvardDesign ?? null,
      ...(p ? { policy: p } : {}),
    };
  }

  function applyShelfAndMeta(shelf, meta) {
    if (shelf && typeof shelf === 'object') {
      state.shelf = {
        maxRuns: Number(shelf.maxRuns) || MAX_SHELF_RUNS,
        activeId: shelf.activeId ?? null,
        compareAId: shelf.compareAId ?? null,
        compareBId: shelf.compareBId ?? null,
        runs: Array.isArray(shelf.runs) ? shelf.runs : [],
      };
    }
    state.meta = meta ?? null;
    const runDesigns = extractRunDesigns(meta);
    if (state.shelf.activeId && runDesigns && !datasetDesignsByRunId.has(state.shelf.activeId)) {
      datasetDesignsByRunId.set(state.shelf.activeId, runDesigns);
    }
    if (state.meta) {
      populateFacets(state.meta);
    }
    syncSidebarSummary();
    syncModeButtons();
    syncVisibility();
    kpiViews.renderRunsTab();
  }

  function buildActiveRunBadgeText() {
    if (!state.meta) return '';
    const s = state.slice;
    const parts = [];
    if (state.mode === 'delta' && s?.labelA && s?.labelB) {
      parts.push(`\u0394 ${s.labelA} \u2212 ${s.labelB}`);
    } else {
      const run = activeShelfRun();
      const base = run?.label || state.meta.designLabel || state.meta.fileName || 'Campaign';
      parts.push(`${base} (${fmtHours(s?.kpis?.hours ?? state.meta.totalMeasuredHours)})`);
    }
    if (state.filter.patternZone === 'inner') parts.push('Inner');
    else if (state.filter.patternZone === 'outer') parts.push('Outer/Rejoin');
    if (state.filter.fleetMix !== 'all') parts.push(formatFleetMixLabel(state.filter.fleetMix));
    if (state.filter.wind !== 'all') parts.push(formatWindLabel(state.filter.wind));
    if (state.filter.towerMode !== 'all') parts.push(formatTowerLabel(state.filter.towerMode));
    if (state.filter.tempTag !== 'all') parts.push(formatTempTagLabel(state.filter.tempTag));
    if (state.filter.errorProfile !== 'all') parts.push(formatErrorLabel(state.filter.errorProfile));
    if (state.filter.pilotProfile !== 'all') parts.push(formatPilotProfileLabel(state.filter.pilotProfile));
    return parts.join(' \u00b7 ').slice(0, 120);
  }

  function pushOverlayState() {
    const s = state.slice;
    const deltaLabel = state.mode === 'delta' && s?.labelA && s?.labelB
      ? `${s.labelA} \u2212 ${s.labelB}`
      : null;
    const insets = measureOverlayInsets();
    overlay.setState({
      visible: state.overlayVisible && state.viewMode === '2d' && Boolean(state.meta),
      mode: state.mode,
      spatialMode: state.spatialMode,
      activeTiers: buildActiveTiersPayload(state.activeTiers),
      gridSpec: s?.gridSpec ?? null,
      tierGrids: s?.tierGrids ?? null,
      deltaGrid: s?.deltaGrid ?? null,
      deltaLabel,
      activeRunText: buildActiveRunBadgeText(),
      clusters: activeSliceClusters(),
      sampleEvents: Array.isArray(s?.sampleEvents) ? s.sampleEvents : [],
      collisions: activeSliceCollisions(),
      opacity: state.opacityPct / 100,
      selectedClusterRank: state.selectedClusterRank,
      selectedEvent: state.selectedEvent,
      verticalGuide: vertTab.buildGuidePayload(),
      ...insets,
    });
    requestMapDraw?.();
  }

  function renderActiveTab() {
    if (inspectorTabs.activeId !== state.activeTab) {
      inspectorTabs.select(state.activeTab, { silent: true });
    }
    panelRuns.hidden = state.activeTab !== 'runs';
    panelTopN.hidden = state.activeTab !== 'topn';
    panelDelta.hidden = state.activeTab !== 'delta';
    panelVertical.hidden = state.activeTab !== 'vertical';
    panelMatrix.hidden = state.activeTab !== 'matrix';

    if (state.activeTab === 'runs') kpiViews.renderRunsTab();
    else if (state.activeTab === 'topn') replayUi.renderTopNTab();
    else if (state.activeTab === 'delta') kpiViews.renderDeltaTab();
    else if (state.activeTab === 'vertical') vertTab.renderCanvases();
    else if (state.activeTab === 'matrix') kpiViews.renderMatrixTab();
  }

  function setActiveTab(tabId) {
    if (!INSPECTOR_TABS.some((t) => t.id === tabId)) return;
    state.activeTab = tabId;
    vertTab.resetOnTabChange(tabId);
    vertTab.syncLayout();
    renderActiveTab();
    pushOverlayState();
  }

  // ---- Filter & Mode Interactions ----------------------------------------
  function onToggleTier(tierId) {
    state.activeTiers[tierId] = !state.activeTiers[tierId];
    syncTierButtons();

    if (!state.spatialUserOverride && state.spatialMode !== 'flow') {
      const { red, purple, yellow, green } = state.activeTiers;
      if (red && !purple && !yellow && !green) {
        state.spatialMode = 'cpa';
        syncSpatialButtons();
      } else if (!red && (purple || yellow || green)) {
        state.spatialMode = 'trigger';
        syncSpatialButtons();
      }
    }

    state.selectedClusterRank = null;
    state.selectedEvent = null;
    requestSliceQuery();
  }

  function setSpatialMode(nextMode) {
    state.spatialMode = nextMode;
    syncSpatialButtons();
    requestSliceQuery();
  }

  function setAnalysisMode(nextMode) {
    if (nextMode === 'delta') {
      const availMap = resolvePresetAvailability(state.meta, state.shelf);
      const currentInfo = availMap.get(state.deltaPreset);
      if (!currentInfo?.available) {
        const prefShelf = availMap.get('design_b_minus_a');
        const firstAvail = prefShelf?.available ? prefShelf : [...availMap.values()].find((v) => v.available);
        if (!firstAvail) {
          state.mode = 'map';
          syncModeButtons();
          return;
        }
        state.deltaPreset = firstAvail.def.id;
      }
    }
    state.mode = nextMode;
    state.selectedClusterRank = null;
    state.selectedEvent = null;
    syncModeButtons();
    requestSliceQuery();
    if (state.mode === 'delta' && state.inspectorOpen && state.activeTab !== 'vertical') {
      setActiveTab('delta');
    }
  }

  function setGridKind(kind, fitNow = false) {
    state.gridKind = kind === 'zoom' ? 'zoom' : 'full';
    syncDomainButtons();
    syncFilterBadge();
    requestSliceQuery({ fitAfter: fitNow });
  }

  function setOverlayVisible(visible) {
    const next = Boolean(visible) && Boolean(state.meta);
    state.overlayVisible = next;
    if (next && state.viewMode !== '2d') {
      ensure2dView?.();
      state.viewMode = '2d';
    }
    syncVisibility();
    pushOverlayState();
  }

  function resetAllFilters() {
    state.filter = {
      fleetMix: 'all',
      wind: 'all',
      towerMode: 'all',
      tempTag: 'all',
      errorProfile: 'all',
      pilotProfile: 'all',
      pairClass: 'all',
      altBand: 'all',
      patternZone: 'all',
    };
    state.includeRunwayBusy = false;
    state.showPausedAircraft = false;
    state.gridKind = 'full';
    state.selectedClusterRank = null;
    state.selectedEvent = null;
    for (const def of SLICE_DEFS) {
      if (sliceSelects[def.key]) sliceSelects[def.key].value = 'all';
    }
    syncZoneButtons();
    syncTierButtons();
    syncDomainButtons();
    syncFilterBadge();
    requestSliceQuery({ fitAfter: true });
    onHotSpotUiChange?.();
  }

  // ---- Worker Slice Query ------------------------------------------------
  async function requestSliceQuery({ fitAfter = false } = {}) {
    if (disposed || !state.meta) return;
    const seq = ++querySeq;
    const availMap = resolvePresetAvailability(state.meta, state.shelf);
    const presetInfo = availMap.get(state.deltaPreset);
    const workerPresetId = presetInfo?.workerId ?? state.deltaPreset;
    const activeContrastFacet = state.mode === 'delta'
      ? (DELTA_PRESETS.find((d) => d.id === state.deltaPreset)?.contrastFacet ?? null)
      : null;
    const tiersObj = buildActiveTiersPayload(state.activeTiers);

    const effFleetMix = activeContrastFacet === 'fleetMix' ? 'all' : state.filter.fleetMix;
    const effWind = activeContrastFacet === 'wind' ? 'all' : state.filter.wind;
    const effTower = activeContrastFacet === 'towerMode' ? 'all' : state.filter.towerMode;
    const effError = activeContrastFacet === 'errorProfile' ? 'all' : state.filter.errorProfile;
    const effPilot = activeContrastFacet === 'errorProfile' ? 'all' : state.filter.pilotProfile;

    const filterPayload = {
      tiers: tiersObj,
      activeTiers: tiersObj,
      includeRunwayBusy: Boolean(state.includeRunwayBusy),
      spatialMode: state.spatialMode,
      fleetMix: effFleetMix,
      wind: effWind,
      tower: effTower,
      towerMode: effTower,
      tempTag: state.filter.tempTag,
      errorProfile: effError,
      pilotProfile: effPilot,
      pairClass: state.filter.pairClass,
      altBand: state.filter.altBand,
      patternZone: state.filter.patternZone,
    };

    const queryPayload = {
      slot: 'main',
      filter: filterPayload,
      mode: state.mode,
      deltaPreset: state.mode === 'delta' ? workerPresetId : undefined,
      gridKind: state.gridKind,
    };
    if (state.mode === 'delta' && (workerPresetId === 'shelf_b_minus_a' || workerPresetId === 'design_b_minus_a') && hasValidShelfPair()) {
      queryPayload.compareAId = state.shelf.compareAId;
      queryPayload.compareBId = state.shelf.compareBId;
    }

    try {
      const res = await workerRequest('querySlice', queryPayload);
      if (disposed || seq !== querySeq) return;
      state.slice = res;
      vertTab.resetOnSlice();
      setError('');
      kpiViews.renderKpiStrip();
      renderActiveTab();
      pushOverlayState();

      if (fitAfter && res.gridSpec && typeof fitMapBounds === 'function') {
        fitMapBounds({
          minX: res.gridSpec.xMin,
          maxX: res.gridSpec.xMax,
          minY: res.gridSpec.yMin,
          maxY: res.gridSpec.yMax,
        });
      }
    } catch (err) {
      if (disposed || seq !== querySeq) return;
      setError(plainErrorText(err, 'Could not slice hot-spot data.'));
    }
  }

  // ---- Event Wiring ------------------------------------------------------
  btnOpenInspector.addEventListener('click', () => {
    state.inspectorOpen = true;
    setRightMode?.('hotspot');
    renderActiveTab();
    pushOverlayState();
  });
  btnSidebarOverlay.addEventListener('click', () => setOverlayVisible(!state.overlayVisible));
  btnRunsOverlayToggle.addEventListener('click', () => setOverlayVisible(!state.overlayVisible));

  btnLoadCleanBaseline.addEventListener('click', () => { shelfIo.handleLoadCleanBaseline(); });
  btnAddShelfFile.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const files = fileInput.files ? Array.from(fileInput.files) : [];
    fileInput.value = '';
    if (files.length) shelfIo.handleLoadFiles(files);
  });
  shelfIo.bindDropTarget(shelfDropZone);
  shelfIo.bindDropTarget(sidebarDropCard);

  btnExportActive.addEventListener('click', shelfIo.handleExportJson);
  btnCloseOverlay.addEventListener('click', () => setOverlayVisible(false));

  btnFilters.addEventListener('click', (e) => {
    e.stopPropagation();
    setFilterPopoverOpen(!state.filterPopoverOpen);
  });
  btnClosePopover.addEventListener('click', () => setFilterPopoverOpen(false));
  btnResetFilters.addEventListener('click', resetAllFilters);

  const onDocumentPointerDown = (e) => {
    if (!state.filterPopoverOpen) return;
    if (filtersPopover.contains(e.target) || btnFilters.contains(e.target)) return;
    setFilterPopoverOpen(false);
  };

  // Wire arrow-key roving focus onto ribbon & popover radiogroups (Defect #5; Replay/Delta/Matrix radiogroups wired in sub-controllers).
  const radioCleanups = [
    wireRadioGroup(modeGroup, {
      onSelect: (radio) => {
        const id = radio.dataset.val;
        if (id) setAnalysisMode(id);
      },
    }),
    wireRadioGroup(spatialGroup, {
      onSelect: (radio) => {
        const id = radio.dataset.val;
        if (id) {
          state.spatialUserOverride = true;
          setSpatialMode(id);
        }
      },
    }),
    wireRadioGroup(zoneSegGroup, {
      onSelect: (radio) => {
        const id = radio.dataset.val;
        if (!id || state.filter.patternZone === id) return;
        state.filter.patternZone = id;
        state.selectedClusterRank = null;
        state.selectedEvent = null;
        syncZoneButtons();
        syncFilterBadge();
        requestSliceQuery();
      },
    }),
    wireRadioGroup(domainGroup, {
      onSelect: (radio) => {
        const id = radio.dataset.val;
        if (id) setGridKind(id, true);
      },
    }),
  ];

  const onDocumentKeyDown = (e) => {
    if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape' && state.filterPopoverOpen) {
      setFilterPopoverOpen(false);
      btnFilters.focus();
      return;
    }
    if (e.key === 'Escape') {
      vertTab.handleEscape();
    }
  };
  const globalCleanups = [];
  const bindGlobal = (target, type, fn) => {
    if (!target?.addEventListener) return;
    if (typeof listen === 'function') {
      globalCleanups.push(listen(target, type, fn));
    } else {
      target.addEventListener(type, fn);
      globalCleanups.push(() => target.removeEventListener(type, fn));
    }
  };
  if (typeof document !== 'undefined') {
    bindGlobal(document, 'pointerdown', onDocumentPointerDown);
    bindGlobal(document, 'keydown', onDocumentKeyDown);
  }

  opacitySlider.addEventListener('input', () => {
    state.opacityPct = clampNum(opacitySlider.value, 30, 100, DEFAULT_OPACITY_PCT);
    opacityOut.textContent = `${state.opacityPct}%`;
    pushOverlayState();
  });

  chkRwyBusy.addEventListener('change', () => {
    state.includeRunwayBusy = Boolean(chkRwyBusy.checked);
    syncFilterBadge();
    requestSliceQuery();
  });
  chkShowPaused.addEventListener('change', () => {
    state.showPausedAircraft = Boolean(chkShowPaused.checked);
    syncFilterBadge();
    onHotSpotUiChange?.();
    requestMapDraw?.();
  });

  const onWindowResize = () => scheduleInsetRefresh();
  if (typeof window !== 'undefined') {
    bindGlobal(window, 'resize', onWindowResize);
  }

  // Initial sync
  syncTierButtons();
  syncSpatialButtons();
  syncZoneButtons();
  syncModeButtons();
  syncDomainButtons();
  syncFilterBadge();
  syncSidebarSummary();
  kpiViews.renderKpiStrip();
  renderActiveTab();
  syncVisibility();

  // ---- Public API --------------------------------------------------------
  return {
    overlay,

    setInspectorOpen(open) {
      if (disposed) return;
      state.inspectorOpen = Boolean(open);
      if (!state.inspectorOpen) {
        vertTab.resetOnClose();
      }
      vertTab.syncLayout();
      if (state.inspectorOpen) {
        renderActiveTab();
      }
      pushOverlayState();
      scheduleInsetRefresh();
    },

    onRightModeChanged(mode) {
      if (disposed) return;
      state.inspectorOpen = mode === 'hotspot';
      if (!state.inspectorOpen) {
        vertTab.resetOnClose();
      }
      vertTab.syncLayout();
      if (state.inspectorOpen) {
        renderActiveTab();
      }
      pushOverlayState();
      scheduleInsetRefresh();
    },

    shouldHideLiveAircraft() {
      return Boolean(state.overlayVisible && state.viewMode === '2d' && state.meta && !state.showPausedAircraft);
    },

    onReplayTick(simT) {
      replayUi.onReplayTick(simT);
    },

    onMapHover(hit) {
      if (disposed || !state.overlayVisible) return;
      const changed = overlay.setHover(hit ?? null);
      if (changed !== false) requestMapDraw?.();
    },

    onMapClick(hit) {
      if (disposed || !state.overlayVisible) return;
      if (!hit) {
        if (state.selectedEvent) {
          state.selectedEvent = null;
          pushOverlayState();
          if (state.activeTab === 'topn') replayUi.renderTopNTab();
        }
        return;
      }

      if (hit.kind === 'cluster' || hit.type === 'cluster' || hit.cluster) {
        const cl = hit.cluster ?? hit;
        state.selectedClusterRank = cl.rank ?? hit.rank ?? null;
        state.selectedExampleIdx = 0;
        state.selectedEvent = null;
        state.inspectorOpen = true;
        setRightMode?.('hotspot');
        setActiveTab('topn');
        pushOverlayState();
        return;
      }

      if (hit.kind === 'event' || hit.type === 'event' || hit.type === 'collision' || hit.event) {
        state.selectedEvent = hit.event ?? hit;
        state.inspectorOpen = true;
        setRightMode?.('hotspot');
        setActiveTab('topn');
        pushOverlayState();
      }
    },

    onViewChanged(view) {
      if (disposed) return;
      state.viewMode = view === '3d' ? '3d' : '2d';
      replayUi.onViewChanged(state.viewMode);
      syncVisibility();
      pushOverlayState();
    },

    refreshInsets() {
      scheduleInsetRefresh();
    },

    clearActiveReplay() {
      if (disposed) return;
      replayUi.clearActiveReplay();
    },

    setOverlayVisible,

    dispose() {
      if (disposed) return;
      disposed = true;
      try { shelfIo.dispose(); } catch { /* ignore */ }
      try { sweepCtrl.dispose(); } catch { /* ignore */ }

      if (cancelInsetTimer) {
        try { cancelInsetTimer(); } catch { /* ignore */ }
        cancelInsetTimer = null;
      }
      for (const stop of globalCleanups.splice(0)) {
        try { stop(); } catch { /* ignore */ }
      }
      for (const stop of radioCleanups.splice(0)) {
        try { stop(); } catch { /* ignore */ }
      }
      try { kpiViews.dispose(); } catch { /* ignore */ }
      try { inspectorTabs.dispose(); } catch { /* ignore */ }

      for (const entry of pending.values()) {
        entry.reject(new Error('Workspace closed.'));
      }
      pending.clear();

      if (dataWorker) {
        try { dataWorker.terminate(); } catch { /* ignore */ }
        dataWorker = null;
      }

      try { replayUi.dispose(); } catch { /* ignore */ }
      try { vertTab.dispose(); } catch { /* ignore */ }
      try { chromeResizeObserver?.disconnect(); } catch { /* ignore */ }
      try { overlay.dispose(); } catch { /* ignore */ }
      try { setHotSpotWide?.(false); } catch { /* ignore */ }

      ribbonWrap.remove();
      rightDrawer.remove();
      sidebarRoot.remove();
    },
  };
}
