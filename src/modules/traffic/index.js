// The Traffic Pattern Sim (specs/SPEC-traffic.md): the built-in Moose Jaw setup opens paused
// at 0:00 with its aircraft ready, and Play flies them. mount() builds the screen and wires
// the settings, the engine and the map together; everything it starts runs on the shell's
// scheduler and listeners, so the shell stops it all when the module closes (R4).
//
// The engine is stepped in fixed 0.05 s steps (clock.js): playback speed changes how much
// sim time each frame asks for, never the size of a step, so a run is the same at any frame
// rate. This file is glue: it draws what the engine returns and changes no number.
import { h, clear } from '../../ui-kit/dom.js';
import { createPillGroup } from '../../ui-kit/camera-bar.js';
import { createPopoverManager } from '../../ui-kit/popover.js';
import { PAINT_OPTIONS } from '../../ui-kit/ct156-model.js';
import { createSettings } from '../../storage/settings.js';
import { createControls } from '../../ui-kit/controls.js';
import { DEFAULTS, ALLOWED, LIMITS } from './defaults.js';
import { BUILT_IN, profileSettingDefaults, startingProfile } from './profile.js';
import { createSim, STEP_SEC } from './sim.js';
import { clockText } from './readouts.js';
import { createClock, TEN_SECONDS_STEPS } from './clock.js';
import { buildScene, routeRows, designNotesOf, SI_PATTERN, siPatternPath, GROB_SI_PATTERN, grobSiPatternPath } from './scene.js';
import { simRouteOptions, flownBuildOf, routePath } from './route.js';
import { isAstraRoute, placeAstraPoints } from './astra-design.js';
import { vetDesign, GROB_DESIGNS, HARVARD_DESIGNS } from './astra-designs.js';
import { createGrobEditor, createHarvardEditor, HARVARD_SI_KEYS } from './grob-editor.js';
import { isHarvardRoute, harvardFor, placeHarvardPoints } from './harvard-design.js';
import { normalizePolicy, isDefaultPolicy } from './manoeuvres.js';
import { createPlaybackBar } from './playback-bar.js';
import { createLayout } from './layout.js';
import { createMap2d, hintFor, photoCaption } from './map2d.js';
import { createView3d } from './view3d.js';
import { createSettingsPanel } from './settings-panel.js';
import { createAircraftPanel, hasOwnPattern } from './aircraft.js';
import { createSetupPanel, scenarioAircraft, BUSY_STRAIGHT_IN_SEC } from './setup-panel.js';
import { isPatternDesignId, patternDesignById } from './pattern-designs.js';
import { createDesignBriefingDialog } from './design-briefing.js';
import { straightInDelaySec } from './scenario-timing.js';
import { applyToSetup, memoryStore, pauseOnThrow, within } from './glue.js';
import { trueAltFt, placeStraightInDescent } from './weather.js';
import { trueToMagnetic } from './airfield.js';
import { isPilotProfileActive } from './pilot-profiles.js';

const STYLESHEET = new URL('./traffic.css', import.meta.url).href;

function mount(root, app) {
  const stylesheet = h('link', { rel: 'stylesheet', href: STYLESHEET });
  document.head.append(stylesheet);

  const settings = createSettings(memoryStore(), DEFAULTS, { allowed: ALLOWED });
  const controls = createControls(settings);

  // What opens: the built-in Moose Jaw, copied so nothing edits it. The home field is the SOF's alone and no longer moves the Traffic sim
  // (the owner's ruling; the co-author's US bases had opened V6's generic pattern here), so no home is passed.
  // "Scenarios and notes", with its saved profiles, came off the screen (the owner's ruling: a drop-down of the
  // ready-made scenarios is enough), so a profile saved earlier is no longer opened: nothing on screen could
  // leave it. profiles-panel.js and profile-store.js stay until the owner says (Traffic future list).
  const start = startingProfile({ last: null, saved: [], home: null });
  const place = start.place; // what the map's hint calls the setup ("Moose Jaw")
  settings.update({ ...profileSettingDefaults(), ...start.profile.settings });
  // The Graphics choice is the one setting kept across a reload (TR-152): a switch reloads the page, and Traffic's other settings
  // start fresh at Moose Jaw each time.
  const savedGraphics = app.storage?.get?.('graphicsQuality', null);
  if (savedGraphics === 'high' || savedGraphics === 'low') settings.update({ graphicsQuality: savedGraphics });
  const setup = /** @type {any} */ ({ version: 1, name: start.profile.name, anchor: structuredClone(start.profile.anchor), routes: structuredClone(start.profile.routes), aircraft: structuredClone(start.profile.aircraft) });
  // The built-in Moose Jaw opens on the Busy circuit scenario, in 260°M at 15 kt (the owner's ruling; °M, TR-65).
  const opensBusy = start.profile === BUILT_IN[0].profile;
  // The scenario loaded and its seed, so a change of "Busy circuit: Grobs" reloads the same picture (map ticket 26).
  let scenarioNow = opensBusy ? { id: 'busy', seed: 1 } : null;
  function syncPilotSetup(values) {
    const prof = typeof values?.pilotProfile === 'string' ? values.pilotProfile : 'ideal';
    const active = isPilotProfileActive(prof);
    setup.pilotProfile = active ? prof : 'ideal';
    setup.flyingDeviations = active && Boolean(values?.flyingDeviations);
    setup.oodaPerception = active && Boolean(values?.oodaPerception);
    if (!active && setup.pilotOverrides) delete setup.pilotOverrides;
    if (!Number.isFinite(setup.pilotSeed)) setup.pilotSeed = scenarioNow?.seed ?? start.profile.seed ?? 1;
  }
  applyToSetup(setup, settings.get());
  syncPilotSetup(settings.get());
  if (opensBusy) setup.aircraft = scenarioAircraftNow('busy', 1);
  const sim = createSim(setup, { seed: start.profile.seed });
  const clock = createClock({ sim, speed: settings.get().speed });
  let selectedRouteId = null; // no route is selected when the sim opens
  let selectedAircraftId = null; // the aircraft card picked: only it shows its caution ring and glide circle (the owner's ruling)
  let stopFrames = null;
  let cached = null; // sim.state() for this moment, worked out once however often it is asked
  let cachedStep = -1;
  let prevPoses = null; // previous step's aircraft poses for smooth 1x visual interpolation (Z1)

  const state = () => {
    if (!cached) {
      cached = sim.state();
      cachedStep = sim.steps;
    }
    return cached;
  };

  function capturePrevPoses() {
    const st = cached && cachedStep === sim.steps ? cached : sim.state();
    const map = prevPoses ?? new Map();
    map.clear();
    for (let i = 0; i < st.aircraft.length; i++) {
      const a = st.aircraft[i];
      map.set(a.id, {
        status: a.status,
        onGround: a.onGround,
        landed: a.landed,
        x: a.x,
        y: a.y,
        alt: a.alt,
        headingDeg: a.headingDeg,
        bankDeg: a.bankDeg,
        pitchDeg: a.pitchDeg,
        trackDeg: a.trackDeg,
        drawHeadingDeg: a.drawHeadingDeg,
        drawBankDeg: a.drawBankDeg,
        drawOf: a.drawOf,
      });
    }
    prevPoses = map;
  }

  function lerpAngleDeg(a, b, t) {
    const d = ((((b - a) % 360) + 540) % 360) - 180;
    return (((a + d * t) % 360) + 360) % 360;
  }

  function visualState() {
    const st = state();
    if (!prevPoses || clock.mode !== 'running') return st;
    const blend = clock.blend;
    if (blend >= 1) return st;
    const inv = 1 - blend;
    const list = st.aircraft.map((ac) => {
      const prev = prevPoses.get(ac.id);
      if (!prev) return ac;
      if (prev.status !== ac.status || prev.onGround !== ac.onGround || prev.landed !== ac.landed) return ac;
      if (!Number.isFinite(prev.x) || !Number.isFinite(prev.y) || !Number.isFinite(prev.alt)) return ac;
      if (!Number.isFinite(ac.x) || !Number.isFinite(ac.y) || !Number.isFinite(ac.alt)) return ac;
      if (Math.hypot(ac.x - prev.x, ac.y - prev.y) >= 500 || Math.abs(ac.alt - prev.alt) >= 500) return ac;
      const x = prev.x * inv + ac.x * blend;
      const y = prev.y * inv + ac.y * blend;
      const alt = prev.alt * inv + ac.alt * blend;
      const headingDeg = Number.isFinite(prev.headingDeg) && Number.isFinite(ac.headingDeg)
        ? lerpAngleDeg(prev.headingDeg, ac.headingDeg, blend)
        : ac.headingDeg;
      const bankDeg = Number.isFinite(prev.bankDeg) && Number.isFinite(ac.bankDeg)
        ? prev.bankDeg * inv + ac.bankDeg * blend
        : ac.bankDeg;
      const pitchDeg = Number.isFinite(prev.pitchDeg) && Number.isFinite(ac.pitchDeg)
        ? prev.pitchDeg * inv + ac.pitchDeg * blend
        : ac.pitchDeg;
      const trackDeg = Number.isFinite(prev.trackDeg) && Number.isFinite(ac.trackDeg)
        ? lerpAngleDeg(prev.trackDeg, ac.trackDeg, blend)
        : ac.trackDeg;
      const prevDrawn = Number.isFinite(prev.drawHeadingDeg) && Number.isFinite(prev.drawBankDeg) && prev.drawOf === prev.headingDeg;
      const currDrawn = Number.isFinite(ac.drawHeadingDeg) && Number.isFinite(ac.drawBankDeg) && ac.drawOf === ac.headingDeg;
      if (prevDrawn || currDrawn) {
        const dH0 = prevDrawn ? prev.drawHeadingDeg : prev.headingDeg;
        const dH1 = currDrawn ? ac.drawHeadingDeg : ac.headingDeg;
        const dB0 = prevDrawn ? prev.drawBankDeg : prev.bankDeg;
        const dB1 = currDrawn ? ac.drawBankDeg : ac.bankDeg;
        const drawHeadingDeg = Number.isFinite(dH0) && Number.isFinite(dH1) ? lerpAngleDeg(dH0, dH1, blend) : ac.drawHeadingDeg;
        const drawBankDeg = Number.isFinite(dB0) && Number.isFinite(dB1) ? dB0 * inv + dB1 * blend : ac.drawBankDeg;
        return { ...ac, x, y, alt, headingDeg, bankDeg, pitchDeg, trackDeg, drawHeadingDeg, drawBankDeg, drawOf: headingDeg };
      }
      return { ...ac, x, y, alt, headingDeg, bankDeg, pitchDeg, trackDeg };
    });
    return { ...st, aircraft: list };
  }

  // ---- the screen -----------------------------------------------------------------
  const bar = createPlaybackBar({
    controls,
    settings,
    listen: app.listen,
    available: { photo: true, view3d: true, windTrack: true, reach: true }, // the wind is set in the Setup column (setup-panel.js)
    layersInBar: false, // the layers live in the top-bar Display popover (TR-276)
    on: {
      play,
      pause,
      rewind,
      reset: resetRun,
      step: (seconds) => stepBy(seconds),
      fit: () => (shown === '3d' ? view3d.preset('fit') : map.fit()),
      fitAll: () => (shown === '3d' ? view3d.preset('fit') : map.fitAll()),
      speed: (x) => settings.update({ speed: x }),
      runwayChange: () => {
        changed();
      },
      modeChange: (mode) => setWorkspaceMode(mode),
      modeDisabledPick: (_id, reason) => {
        if (reason) toast(reason);
      },
      toggleCleanView: () => setCleanView(!cleanView),
    },
  });
  const ui = createLayout({
    bar,
    listen: app.listen,
    on: {
      toggleRoute,
      routeLine: (id, change) => setRouteLine(id, change),
      toggleColumn: (name, open) => {
        if (name === 'routes' && open) setupCollapsedByHotSpots = false;
        app.scheduler.after(0, () => {
          if (unmounted) return;
          hotSpotWorkspace?.refreshInsets?.();
          redraw();
        });
      },
      rightModeChanged: (mode) => {
        if (unmounted) return;
        if (mode === 'hotspot' && workspaceMode !== 'hotspots') {
          workspaceMode = 'hotspots';
          setCleanView(false);
          if (ui.isColumnOpen('routes')) {
            setupCollapsedByHotSpots = true;
            ui.setColumnOpen('routes', false);
          } else {
            setupCollapsedByHotSpots = false;
          }
        } else if (mode === 'aircraft' && workspaceMode === 'hotspots') {
          workspaceMode = 'fly';
        }
        syncHotSpotBarBtn();
        hotSpotWorkspace?.onRightModeChanged?.(mode);
        app.scheduler.after(0, () => {
          if (unmounted) return;
          hotSpotWorkspace?.refreshInsets?.();
          redraw();
        });
      },
    },
    filterSplits: true,
  });
  const aircraftPanel = createAircraftPanel({ controls, timers: app.scheduler, settings, sim, setup, clock, onChange: () => changed(), onSelectAircraft: (id) => { selectedAircraftId = id; redraw(); }, onCockpitCamera: (id) => cockpitCamera(id) }); // the camera stays put (the owner's ruling); the 3D bar's Follow still follows
  ui.slots.spawner.append(aircraftPanel.elements.spawner);
  ui.slots.aircraft.append(aircraftPanel.elements.aircraft);
  ui.slots.conflicts.append(aircraftPanel.elements.conflicts);
  // "Reset photo alignment" goes back to the setup's own trim and offsets (V6's photo block, T8).
  const photo = setup.view?.photo ?? {};
  const photoHome = { photoTrim: photo.trim ?? DEFAULTS.photoTrim, photoEastFt: photo.offsetEastFt ?? DEFAULTS.photoEastFt, photoNorthFt: photo.offsetNorthFt ?? DEFAULTS.photoNorthFt };
  // The Scenario drop-down (including nested TR-277 Pattern Designs + Briefing dialog) and wind dial at top of Setup.
  let activePatternDesignId = null;
  function togglePatternDesignLines() {
    const pat1 = setup.routes.find((r) => r.id === 'PAT1');
    const astra = setup.routes.find((r) => r.id === 'PAT_ASTRA');
    const targets = [pat1, astra].filter(Boolean);
    if (!targets.length) return false;
    const anyHidden = targets.some((r) => r.visible === false);
    for (const r of targets) r.visible = anyHidden;
    showRoutes();
    redraw();
    toast(anyHidden ? 'Harvard & Grob pattern lines shown.' : 'Harvard & Grob pattern lines hidden.');
    return anyHidden;
  }
  const briefingDialog = createDesignBriefingDialog({
    host: root,
    onFly: (id) => loadScenario(id),
    onResetBaseline: () => loadScenario('busy'),
    onToggleLines: () => togglePatternDesignLines(),
    getActiveDesignId: () => activePatternDesignId,
  });
  const setupPanel = createSetupPanel({
    controls,
    settings,
    onScenario: (id) => loadScenario(id),
    onBriefing: (id, triggerEl) => briefingDialog.open(id, triggerEl),
  });
  ui.slots.setup.append(setupPanel.element);
  setupPanel.addRunway(bar.runway); // the Active runway list, under the wind (the owner's ruling)
  // The Grob and Harvard pattern editors live inside the dedicated Edit Pattern workspace mode (TR-276).
  const grobEditor = createGrobEditor({ read: readGrob, fly: flyGrobDesign, timers: app.scheduler, onChange: () => redraw(), controls });
  const harvardEditor = createHarvardEditor({ read: readHarvard, fly: flyHarvardDesign, timers: app.scheduler, onChange: () => redraw() });
  grobEditor.element.hidden = true;
  harvardEditor.element.hidden = true;

  // Variant 1 Workspace state machine (Fly | Edit Pattern | Hot-Spots) + Clean View (H).
  let workspaceMode = 'fly'; // 'fly' | 'edit' | 'hotspots'
  let editing = ''; // '' | 'grob' | 'harvard' | 'harvard-si'
  let lastEditTab = 'grob';
  let prevViewBeforeEdit = null;
  let setupCollapsedByHotSpots = false;
  let cleanView = false;

  const editTabGroup = createPillGroup({
    prefix: 'ui',
    label: 'Pattern to edit',
    role: 'radiogroup',
    items: [
      { id: 'grob', label: 'Grob', title: 'Edit Grob (CT-102B) pattern on 2D map' },
      { id: 'harvard', label: 'Harvard OHB', title: 'Edit Harvard (CT-156) overhead break on 2D map' },
      { id: 'harvard-si', label: 'Harvard SI', title: 'Edit Harvard (CT-156) straight-in on 2D map' },
    ],
    onPick: (which) => selectEditTab(which),
  });
  editTabGroup.set('grob');
  const editDoneBtn = h(
    'button',
    {
      type: 'button',
      class: 'button primary ui-btn-compact edit-pattern-done',
      title: 'Finish pattern editing and return to Fly mode',
      onclick: () => setWorkspaceMode('fly'),
    },
    'Done',
  );
  const editPatternBar = h('div', { class: 'edit-pattern-bar' }, editTabGroup.element, editDoneBtn);
  ui.slots.grob.append(editPatternBar, grobEditor.element, harvardEditor.element);

  function syncPatternEditorsVisibility() {
    grobEditor.element.hidden = workspaceMode !== 'edit' || editing !== 'grob';
    harvardEditor.element.hidden = workspaceMode !== 'edit' || (editing !== 'harvard' && editing !== 'harvard-si');
  }

  function refreshPatternEditors() {
    grobEditor.refresh();
    harvardEditor.refresh();
    syncPatternEditorsVisibility();
  }

  function selectEditTab(which) {
    const target = which === 'harvard' || which === 'harvard-si' ? which : 'grob';
    editing = target;
    lastEditTab = target;
    editTabGroup.set(target);
    const route = target === 'grob' ? grobRoute() : harvardRoute();
    if (route) route.visible = true;
    if (target === 'harvard-si') {
      siPatternShown = true; // the SI pattern's line, and the SI Rejoin its handles sit on
      const ent2 = setup.routes.find((r) => r.id === 'ENT2');
      if (ent2) ent2.visible = true;
    }
    syncPatternEditorsVisibility();
    showRoutes();
    (target === 'grob' ? grobEditor : harvardEditor).open();
    // Keep the Edit Pattern tab switcher + Done bar visible at the top of the left column
    // (overrides grobEditor.open()'s smooth scrollIntoView without editing grob-editor.js).
    const resetLeftScroll = () => {
      for (let p = ui.slots.grob; p && p !== ui.element; p = p.parentElement) {
        if (typeof p.scrollTo === 'function') p.scrollTo({ top: 0, behavior: 'instant' });
        p.scrollTop = 0;
      }
    };
    resetLeftScroll();
    app.scheduler.after(0, () => {
      if (!unmounted && workspaceMode === 'edit') resetLeftScroll();
    });
    redraw();
  }

  function setCleanView(active) {
    const next = Boolean(active);
    if (cleanView === next) return;
    cleanView = next;
    popovers.closeAll({ focus: false });
    ui.setCleanView(cleanView);
    bar.setCleanView(cleanView);
    bar.setTallyHidden(cleanView || workspaceMode === 'hotspots');
    ui.syncTopBarHeight();
    hotSpotWorkspace?.refreshInsets?.();
    redraw();
  }

  function setWorkspaceMode(nextMode) {
    const target = nextMode === 'edit' || nextMode === 'hotspots' ? nextMode : 'fly';
    popovers.closeAll({ focus: false });

    if (target === 'edit' && hotSpotReplayActive) {
      toast('Exit Replay before editing patterns.');
      syncHotSpotBarBtn();
      return;
    }

    if (workspaceMode === 'edit' && target !== 'edit') {
      editing = '';
      grobEditor.element.hidden = true;
      harvardEditor.element.hidden = true;
      ui.setLeftMode('setup');
      const restore3d = target === 'fly' && prevViewBeforeEdit === '3d' && settings.get().view === '2d';
      prevViewBeforeEdit = null;
      if (restore3d) settings.update({ view: '3d' });
    }

    if (workspaceMode === 'hotspots' && target !== 'hotspots') {
      hotSpotWorkspace?.setInspectorOpen?.(false);
      // Unconditionally clear the static 2D heatmap/ribbon when leaving Hot-Spots so Replay HUD restores cleanly.
      hotSpotWorkspace?.setOverlayVisible?.(false);
      ui.setRightMode('aircraft');
      if (target === 'fly' && setupCollapsedByHotSpots) {
        setupCollapsedByHotSpots = false;
        ui.setColumnOpen('routes', true);
      } else {
        setupCollapsedByHotSpots = false;
      }
    }

    if (target === 'fly') {
      workspaceMode = 'fly';
    } else if (target === 'edit') {
      setCleanView(false);
      if (workspaceMode !== 'edit') {
        prevViewBeforeEdit = settings.get().view;
      }
      workspaceMode = 'edit';
      if (settings.get().view === '3d') settings.update({ view: '2d' });
      ui.setLeftMode('edit');
      selectEditTab(lastEditTab || 'grob');
    } else if (target === 'hotspots') {
      setCleanView(false);
      workspaceMode = 'hotspots';
      if (ui.isColumnOpen('routes')) {
        setupCollapsedByHotSpots = true;
        ui.setColumnOpen('routes', false);
      } else {
        setupCollapsedByHotSpots = false;
      }
      if (!hotSpotWorkspace) {
        ui.setRightMode('hotspot');
        ensureHotSpotWorkspace({ openInspector: true });
      } else {
        ui.setHotSpotModeAvailable(true);
        ui.setRightMode('hotspot');
        hotSpotWorkspace.setInspectorOpen?.(true);
        if (!hotSpotReplayActive) hotSpotWorkspace.setOverlayVisible?.(true);
      }
    }

    syncHotSpotBarBtn();
    ui.syncTopBarHeight();
    app.scheduler.after(0, () => {
      if (unmounted) return;
      hotSpotWorkspace?.refreshInsets?.();
      redraw();
    });
  }

  if (opensBusy) setupPanel.setActive('busy');
  // Hot-Spot Analysis workspace (TR-227 / TR-276): single deduplicated entry in top switcher;
  // zero workers, zero extra JS bytes, and zero per-frame draw overhead until first opened.
  let unmounted = false;
  let hotSpotWorkspace = null;
  let hotSpotLoading = null;
  let hotSpotReplayMod = null;
  let wantOpenInspectorOnLoad = false;
  let inHotSpotReplayApply = false;
  let hotSpotReplayActive = false;
  let hotSpotReplayFloorStep = 0;
  let hotSpotReplaySavedSnap = null;
  let hotSpotReplaySettingsGuard = null;
  let hotSpotReplayTargetId = null;
  let hotSpotReplayPartnerId = null;
  let hotSpotRewindTarget = 0;
  let hotSpotReplayPlayTarget = 0;
  let hotSpotReplayApplier = null;
  const REPLAY_SIM_SETTING_KEYS = [
    'windFromDeg', 'windKt', 'weather', 'fieldTempC',
    'autoDeconflict', 'proceduresOnly', 'randomizeBehaviour', 'randomizeSharePct',
    'flyRoundedTurns', 'radiusFromG', 'manualRadiusFt', 'straightInTurnsForWind',
    'conflictLatFt', 'conflictVertFt', 'cautionLatFt', 'cautionVertFt',
    'stackedLatFt', 'stackedVertFt', 'grobStraightInSpacingFt',
    'plannedStackNoMove', 'grobInitialMoveOver', 'siCatchUpLowApproach',
    'grobLaterBreakFromRollout', 'harvardLaterBreak', 'busyGrobs',
    'pflHold120', 'pflFirstStageFt', 'pflEjectAtLowKey', 'pflKeysIntoWind',
    'pilotProfile', 'flyingDeviations', 'oodaPerception', 'annexJRadio', 'vhfClearanceQueue',
  ];
  const simSettingsSig = (values) => JSON.stringify(REPLAY_SIM_SETTING_KEYS.map((k) => values[k]));
  function syncHotSpotBarBtn() {
    bar.setWorkspaceModeDisabled('edit', hotSpotReplayActive, 'Exit Replay before editing patterns');
    bar.setWorkspaceMode(workspaceMode);
    bar.setTallyHidden(cleanView || workspaceMode === 'hotspots');
  }

  // Top-bar CH 3 VHF comms popover body (TR-259 / TR-263 / TR-276): zero body DOM churn while popover is closed.
  let lastCommsRenderKey = '';
  const commsPopoverBody = h('div', { class: 'tower-freq-popover-body' });
  let commsDrop = null;

  function formatCommsMmSs(tSec) {
    const whole = Number.isFinite(tSec) && tSec > 0 ? Math.floor(tSec) : 0;
    const mins = Math.floor(whole / 60);
    const secs = whole % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function updateTowerFreqDrawer(force = false) {
    const oodaActive = Boolean(setup.annexJRadio || setup.vhfClearanceQueue || (isPilotProfileActive(setup.pilotProfile) && setup.oodaPerception));
    if (!oodaActive) {
      bar.setCommsBusy(null);
      if (!commsDrop?.isOpen) return;
      if (!force && lastCommsRenderKey === 'off') return;
      lastCommsRenderKey = 'off';
      clear(commsPopoverBody);
      commsPopoverBody.append(
        h('p', { class: 'tower-freq-hint' }, 'Enable CYMJ CH 3 Annex J radio or OODA perception in Traffic settings to monitor frequency.'),
      );
      return;
    }
    const stats = sim.radioStats?.() ?? { callCount: 0, steppedOnCount: 0, commsBusyPct: 0 };
    const busyPct = Math.round(Number.isFinite(stats.commsBusyPct) ? stats.commsBusyPct : 0);
    bar.setCommsBusy(busyPct);
    if (!commsDrop?.isOpen) return;

    const entries = sim.comms?.() ?? [];
    const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
    const meanW = (stats.meanQueueWaitSec ?? 0).toFixed(1);
    const maxW = (stats.maxQueueWaitSec ?? 0).toFixed(1);
    const key = `on|${entries.length}|${lastEntry?.t ?? -1}|${lastEntry?.speaker ?? ''}|${lastEntry?.steppedOn ? 1 : 0}|${stats.callCount}|${stats.steppedOnCount}|${busyPct}|${stats.closedExtends ?? 0}|${stats.closedUnables ?? 0}|${meanW}|${maxW}|${stats.unseqFlyThroughs ?? 0}|${stats.unclearedGoArounds ?? 0}|${stats.pflDelays ?? 0}`;
    if (!force && key === lastCommsRenderKey) return;
    lastCommsRenderKey = key;

    clear(commsPopoverBody);
    if (entries.length === 0) {
      commsPopoverBody.append(
        h('p', { class: 'tower-freq-hint' }, 'Frequency quiet. Press Play to monitor CYMJ CH 3 (310.8) traffic calls.'),
      );
    } else {
      const list = h('ul', { class: 'tower-freq-list', 'aria-label': 'CYMJ Tower frequency log' });
      const start = Math.max(0, entries.length - 40);
      for (let i = entries.length - 1; i >= start; i--) {
        const entry = entries[i];
        const isTower = entry.role === 'tower' || entry.speaker === 'TOWER';
        list.appendChild(
          h(
            'li',
            { class: `tower-freq-row${entry.steppedOn ? ' is-stepped' : ''}` },
            h('span', { class: 'tower-freq-time' }, formatCommsMmSs(entry.t)),
            h('span', { class: `tower-freq-speaker ${isTower ? 'is-tower' : 'is-pilot'}` }, entry.speaker || 'PILOT'),
            ...(entry.steppedOn ? [h('span', { class: 'tower-freq-stepped' }, 'STEPPED ON')] : []),
            h('span', { class: 'tower-freq-text' }, entry.text || ''),
          ),
        );
      }
      commsPopoverBody.append(list);
    }
    const queueNote = (setup.vhfClearanceQueue || (stats.maxQueueWaitSec ?? 0) > 0)
      ? ` \u00b7 Mean wait: ${meanW}s \u00b7 Max: ${maxW}s`
      : '';
    const closedNote = (stats.closedExtends || stats.closedUnables)
      ? ` \u00b7 Extends: ${stats.closedExtends ?? 0} \u00b7 Unables: ${stats.closedUnables ?? 0}`
      : '';
    const satParts = [];
    if (stats.unseqFlyThroughs) satParts.push(`Unseq F/T: ${stats.unseqFlyThroughs}`);
    if (stats.unclearedGoArounds) satParts.push(`Uncleared G/A: ${stats.unclearedGoArounds}`);
    if (stats.pflDelays) satParts.push(`PFL Delays: ${stats.pflDelays}`);
    const satNote = satParts.length ? ` \u00b7 ${satParts.join(' \u00b7 ')}` : '';
    commsPopoverBody.append(
      h('div', { class: 'tower-freq-footer' }, `Calls: ${stats.callCount ?? 0} \u00b7 Stepped on: ${stats.steppedOnCount ?? 0} \u00b7 Busy: ${busyPct}%${queueNote}${closedNote}${satNote}`),
    );
  }

  /** Active non-stepped-on VHF transmissions for speech-scaled speech bubbles (0 overhead when OFF). */
  function activeSpeechComms() {
    if (settings.get().showSpeechBubbles !== true) return null;
    if (!setup.annexJRadio && !setup.vhfClearanceQueue && (!isPilotProfileActive(setup.pilotProfile) || !setup.oodaPerception)) return null;
    const entries = sim.comms?.();
    if (!entries || entries.length === 0) return null;
    const nowT = sim.t;
    const active = [];
    for (let i = entries.length - 1; i >= 0 && active.length < 4; i--) {
      const c = entries[i];
      if (c && !c.steppedOn && nowT >= c.t && nowT <= c.untilT) active.push(c);
    }
    return active.length > 0 ? active : null;
  }

  function ensureHotSpotWorkspace({ openInspector = true } = {}) {
    if (openInspector) wantOpenInspectorOnLoad = true;
    if (hotSpotWorkspace || hotSpotLoading || unmounted) return;
    clear(ui.slots.rightInspector);
    ui.slots.rightInspector.append(h('p', { class: 'hs-loading-note', role: 'status' }, 'Loading Hot-Spot workspace…'));
    hotSpotLoading = Promise.all([import('./hotspot-panel.js'), import('./hotspot-replay.js')])
      .then(([panelMod, replayMod]) => {
        hotSpotLoading = null;
        if (unmounted) return;
        const shouldOpen = wantOpenInspectorOnLoad;
        wantOpenInspectorOnLoad = false;
        hotSpotReplayMod = replayMod;
        clear(ui.slots.rightInspector);
        hotSpotWorkspace = panelMod.createHotSpotWorkspace({
          sidebarHost: null,
          rightInspectorHost: ui.slots.rightInspector,
          mapWrap: ui.mapWrap,
          timers: app.scheduler,
          listen: app.listen,
          setRightMode: (mode) => {
            if (unmounted) return;
            ui.setHotSpotModeAvailable(true);
            ui.setRightMode(mode);
            syncHotSpotBarBtn();
            app.scheduler.after(0, () => {
              if (unmounted) return;
              hotSpotWorkspace?.refreshInsets?.();
              redraw();
            });
          },
          getRightMode: () => ui.getRightMode(),
          setHotSpotWide: (wide) => {
            if (unmounted) return;
            ui.setHotSpotWide(wide);
            app.scheduler.after(0, () => {
              if (unmounted) return;
              hotSpotWorkspace?.refreshInsets?.();
              redraw();
            });
          },
          onHotSpotUiChange: () => {
            if (unmounted) return;
            syncHotSpotBarBtn();
            redraw();
          },
          getCurrentWind: () => ({ windFromDeg: setup.windFromDeg, windKt: setup.windKt, fieldTempC: setup.fieldTempC }),
          getActiveDesigns: () => {
            const activePolicy = activeSetupPolicy();
            return {
              astraDesign: grobRoute()?.design ?? null,
              harvardDesign: harvardRoute()?.design ?? null,
              ...(activePolicy ? { policy: activePolicy } : {}),
            };
          },
          onApplyDesigns: (payload) => applyCandidateDesigns(payload),
          getViewMode: () => shown,
          ensure2dView: () => {
            if (settings.get().view === '3d') settings.update({ view: '2d' });
          },
          fitMapBounds: (bounds) => {
            if (bounds) map.fitBounds(bounds, 48);
          },
          requestMapDraw: () => map.requestDraw(),
          onApplyReplay: ({ replayResult, viewMode, cameraState }) => applyHotSpotReplay({ replayResult, viewMode, cameraState }),
          onSwitchReplayView: (viewMode, cameraState, targetId) => switchHotSpotReplayView(viewMode, cameraState, targetId),
          onSeekReplay: (targetSec, reason) => seekHotSpotReplay(targetSec, reason),
          pauseClock: () => {
            if (clock.mode !== 'paused') {
              clock.pause();
              changed();
            }
          },
          onRestoreNormal: () => restoreNormalCircuitFromReplay(),
          onToast: (words) => toast(words),
        });
        hotSpotWorkspace.onViewChanged(shown);
        ui.setHotSpotModeAvailable(true);
        if (shouldOpen && workspaceMode === 'hotspots') {
          ui.setRightMode('hotspot');
          hotSpotWorkspace.setInspectorOpen?.(true);
        }
        syncHotSpotBarBtn();
        app.scheduler.after(0, () => {
          if (unmounted) return;
          hotSpotWorkspace?.refreshInsets?.();
          redraw();
        });
      })
      .catch((err) => {
        hotSpotLoading = null;
        wantOpenInspectorOnLoad = false;
        if (unmounted) return;
        clear(ui.slots.rightInspector);
        ui.slots.rightInspector.append(
          h('p', { class: 'hs-error-note', role: 'alert' }, `Could not load Hot-Spot Analysis: ${err?.message || 'unknown error'}`),
        );
      });
  }

  function switchHotSpotReplayView(arg1, arg2, arg3) {
    let viewMode = arg1;
    let cameraState = arg2;
    let targetId = arg3;
    if (arg1 && typeof arg1 === 'object') {
      viewMode = arg1.viewMode;
      cameraState = arg1.cameraState;
      targetId = arg1.targetId;
    }
    const resolvedCam = cameraState
      ?? hotSpotReplayMod?.cameraStateForReplay?.(viewMode)
      ?? { view: viewMode === '2d' ? '2d' : '3d', camera: null };
    const targetView = resolvedCam?.view === '3d' ? '3d' : '2d';
    const focusId = targetId ?? selectedAircraftId ?? hotSpotReplayTargetId ?? null;
    if (focusId) selectedAircraftId = focusId;

    inHotSpotReplayApply = true;
    try {
      if (settings.get().view !== targetView) {
        settings.update({ view: targetView });
      }
    } finally {
      inHotSpotReplayApply = false;
    }

    if (targetView === '3d') {
      if (focusId) view3d.target(focusId);
      if (resolvedCam?.camera) view3d.setCamera(resolvedCam.camera);
    }

    if (targetView === '2d') {
      const liveAc = state().aircraft;
      const acA = focusId ? liveAc.find((a) => a.id === focusId) : null;
      const acB = hotSpotReplayPartnerId ? liveAc.find((a) => a.id === hotSpotReplayPartnerId) : null;
      if (acA || acB) {
        const cx = acA && acB ? (acA.x + acB.x) / 2 : (acA?.x ?? acB.x);
        const cy = acA && acB ? (acA.y + acB.y) / 2 : (acA?.y ?? acB.y);
        const halfSpan = Math.max(4500, acA && acB ? Math.hypot(acA.x - acB.x, acA.y - acB.y) * 1.6 : 4500);
        map.fitBounds({ minX: cx - halfSpan, maxX: cx + halfSpan, minY: cy - halfSpan, maxY: cy + halfSpan }, 48);
      }
    }
    redraw();
    hotSpotWorkspace?.refreshInsets?.();
  }

  function applyHotSpotReplay({ replayResult, viewMode, cameraState }) {
    if (!hotSpotReplayMod || !replayResult) return;
    cancelReplay();
    stopFrames?.();
    stopFrames = null;
    const targetView = cameraState?.view === '3d' ? '3d' : '2d';
    const srcSetup = replayResult.setup ?? {};
    const rawWindDeg = Number.isFinite(srcSetup.windFromDeg) ? srcSetup.windFromDeg : setup.windFromDeg;
    const windFromDeg = ((Math.round(rawWindDeg) % 360) + 360) % 360 || 360;
    const windKt = Number.isFinite(srcSetup.windKt) ? srcSetup.windKt : setup.windKt;
    const fieldTempC = Number.isFinite(srcSetup.fieldTempC) ? srcSetup.fieldTempC : setup.fieldTempC;

    // Sync UI settings (view, wind dial, temperature, deconfliction, proceduresOnly) without letting
    // settings.subscribe overwrite setup flags or call resetRun().
    inHotSpotReplayApply = true;
    try {
      const srcPilotProfile = isPilotProfileActive(srcSetup.pilotProfile) ? srcSetup.pilotProfile : 'ideal';
      const srcPilotActive = isPilotProfileActive(srcPilotProfile);
      settings.update({
        view: targetView,
        windFromDeg: within(windFromDeg, LIMITS.windFromDeg, DEFAULTS.windFromDeg),
        windKt: within(windKt, LIMITS.windKt, DEFAULTS.windKt),
        weather: 'custom',
        fieldTempC: within(fieldTempC, LIMITS.fieldTempC, DEFAULTS.fieldTempC),
        autoDeconflict: srcSetup.deconflict !== false,
        proceduresOnly: srcSetup.proceduresOnly === true,
        pilotProfile: srcPilotProfile,
        flyingDeviations: srcPilotActive && Boolean(srcSetup.flyingDeviations),
        oodaPerception: srcPilotActive && Boolean(srcSetup.oodaPerception),
        annexJRadio: Boolean(srcSetup.annexJRadio || srcSetup.vhfClearanceQueue),
        vhfClearanceQueue: Boolean(srcSetup.vhfClearanceQueue),
      });
    } finally {
      inHotSpotReplayApply = false;
    }
    lastPilotProfile = settings.get().pilotProfile;
    hotSpotReplaySettingsGuard = simSettingsSig(settings.get());

    const applied = hotSpotReplayMod.applyReplaySnapshotToLive({
      sim,
      setup,
      clock,
      replaySetup: replayResult.setup,
      snapshot: replayResult.snapshot,
      eventMeta: replayResult,
    });
    scenarioNow = null;
    hotSpotReplayActive = true;
    hotSpotReplayFloorStep = Number.isInteger(replayResult.snapshot?.steps) ? replayResult.snapshot.steps : sim.steps;
    hotSpotReplaySavedSnap = replayResult.snapshot ? structuredClone(replayResult.snapshot) : null;
    hotSpotReplayApplier = typeof hotSpotReplayMod?.createReplayActionApplier === 'function'
      ? hotSpotReplayMod.createReplayActionApplier(sim, replayResult.replayActions ?? [], hotSpotReplaySavedSnap)
      : null;
    hotSpotReplayTargetId = applied.targetId;
    hotSpotReplayPartnerId = applied.partnerId;
    hotSpotRewindTarget = sim.t;
    hotSpotReplayPlayTarget = sim.t;
    selectedAircraftId = applied.targetId;
    cached = null; // flush stale sim.state() BEFORE view3d.target() looks up the restored encounter pair
    // Auto-flip right column to Live Aircraft so live cards with "for <callsign>" tags show during Replay.
    ui.setRightMode('aircraft');
    showRoutes();
    refreshPatternEditors();
    aircraftPanel.routesChanged();

    const fit2dOnReplayPair = () => {
      const liveAc = state().aircraft;
      const acA = liveAc.find((a) => a.id === hotSpotReplayTargetId);
      const acB = liveAc.find((a) => a.id === hotSpotReplayPartnerId);
      const cx = acA && acB ? (acA.x + acB.x) / 2 : (acA?.x ?? acB?.x ?? replayResult.cx ?? replayResult.tx ?? 0);
      const cy = acA && acB ? (acA.y + acB.y) / 2 : (acA?.y ?? acB?.y ?? replayResult.cy ?? replayResult.ty ?? 0);
      const halfSpan = Math.max(4500, acA && acB ? Math.hypot(acA.x - acB.x, acA.y - acB.y) * 1.6 : 4500);
      map.fitBounds({ minX: cx - halfSpan, maxX: cx + halfSpan, minY: cy - halfSpan, maxY: cy + halfSpan }, 48);
    };

    if (targetView === '3d' && cameraState?.camera) {
      if (applied.targetId) view3d.target(applied.targetId);
      view3d.setCamera(cameraState.camera);
    } else if (targetView === '2d') {
      fit2dOnReplayPair();
    }
    changed();
    syncHotSpotBarBtn();
    hotSpotWorkspace?.refreshInsets?.();
    const viewLabel = viewMode === '3d-cockpit' ? 'Cockpit' : viewMode === '3d-tower' ? 'Tower' : viewMode === '3d-chase' ? '3D Chase' : '2D';
    if (replayResult.verification?.status === 'drifted') {
      toast(`Hot-Spot Replay ready (${viewLabel}) — warning: re-simulated run drifted from logged CPA (no baked snapshot in this file).`);
    } else if (replayResult.source === 'baked') {
      toast(`Exact root-cause replay ready (${viewLabel}) at ${clockText(clock.simTime)} — press Play or CPA −15s.`);
    } else {
      toast(`Root-cause replay ready (${viewLabel}) at ${clockText(clock.simTime)} — press Play or CPA −15s.`);
    }
  }

  function seekHotSpotReplay(targetSec, reason = 'seek') {
    if (!hotSpotReplayActive || !Number.isFinite(targetSec)) return;
    cancelReplay();
    stopFrames?.();
    stopFrames = null;
    clock.pause();
    if (reason === 'root' && hotSpotReplaySavedSnap) {
      sim.restore(hotSpotReplaySavedSnap);
      hotSpotReplayApplier?.reset();
    } else {
      const wantedStep = Math.max(hotSpotReplayFloorStep, Math.round(targetSec / 0.05));
      if (hotSpotReplayApplier) hotSpotReplayApplier.seekSteps(wantedStep);
      else sim.seekSteps(wantedStep);
    }
    hotSpotRewindTarget = sim.t;
    hotSpotReplayPlayTarget = sim.t;
    cached = null;
    if (shown === '2d') {
      const liveAc = state().aircraft;
      const acA = liveAc.find((a) => a.id === hotSpotReplayTargetId);
      const acB = liveAc.find((a) => a.id === hotSpotReplayPartnerId);
      if (acA || acB) {
        const cx = acA && acB ? (acA.x + acB.x) / 2 : (acA?.x ?? acB?.x ?? 0);
        const cy = acA && acB ? (acA.y + acB.y) / 2 : (acA?.y ?? acB?.y ?? 0);
        const halfSpan = Math.max(4500, acA && acB ? Math.hypot(acA.x - acB.x, acA.y - acB.y) * 1.6 : 4500);
        map.fitBounds({ minX: cx - halfSpan, maxX: cx + halfSpan, minY: cy - halfSpan, maxY: cy + halfSpan }, 48);
      }
    } else if (shown === '3d' && hotSpotReplayTargetId) {
      view3d.target(hotSpotReplayTargetId);
    }
    changed();
    toast(reason === 'root'
      ? `Back at root-cause start (${clockText(sim.t)}).`
      : `Jumped to CPA −15s (${clockText(sim.t)}) — press Play.`);
  }

  function restoreNormalCircuitFromReplay() {
    hotSpotReplayActive = false;
    hotSpotReplayFloorStep = 0;
    hotSpotReplaySavedSnap = null;
    hotSpotReplayApplier = null;
    hotSpotReplaySettingsGuard = null;
    hotSpotReplayTargetId = null;
    hotSpotReplayPartnerId = null;
    selectedAircraftId = null;
    hotSpotReplayMod?.clearReplayStudyFlags?.(setup);
    setup.routes = structuredClone(BUILT_IN[0].profile.routes);
    inHotSpotReplayApply = true;
    try {
      settings.update({
        windFromDeg: DEFAULTS.windFromDeg,
        windKt: DEFAULTS.windKt,
        weather: DEFAULTS.weather,
        fieldTempC: DEFAULTS.fieldTempC,
        autoDeconflict: DEFAULTS.autoDeconflict,
        proceduresOnly: DEFAULTS.proceduresOnly,
        pilotProfile: DEFAULTS.pilotProfile,
        flyingDeviations: DEFAULTS.flyingDeviations,
        oodaPerception: DEFAULTS.oodaPerception,
        annexJRadio: DEFAULTS.annexJRadio,
        vhfClearanceQueue: DEFAULTS.vhfClearanceQueue,
        showSpeechBubbles: DEFAULTS.showSpeechBubbles,
      });
    } finally {
      inHotSpotReplayApply = false;
    }
    lastPilotProfile = settings.get().pilotProfile;
    applyToSetup(setup, settings.get());
    syncPilotSetup(settings.get());
    loadScenario('busy');
    if (shown === '3d') {
      view3d.target(null);
      view3d.preset('field');
    }
    showRoutes();
    refreshPatternEditors();
    syncHotSpotBarBtn();
    toast('Restored default Busy circuit.');
  }

  // Top-bar floating popovers (mounted as direct children of ui.element so .traffic-bar's backdrop-filter never traps position:fixed).
  const popovers = createPopoverManager({ listen: app.listen });
  let settingsDrop = null;

  const settingsPanel = createSettingsPanel({
    controls,
    settings,
    collapsed: false,
    onToggle: (isCollapsed) => {
      if (isCollapsed) {
        settingsPanel.setCollapsed(false);
        settingsDrop?.close({ focus: true });
      }
    },
    onModifiedChange: (count) => bar.setSettingsModifiedCount(count),
    available: { photo: true, view3d: true },
    photoHome,
  });
  bar.setSettingsModifiedCount(settingsPanel.getModifiedCount());
  if (bar.layers) ui.slots.layers.append(bar.layers);

  const makePopoverPanel = (cls, title, content) =>
    h(
      'div',
      { class: `traffic-popover ${cls}`, hidden: true },
      h('div', { class: 'traffic-popover-head' }, h('h2', { class: 'traffic-popover-title' }, title)),
      h('div', { class: 'traffic-popover-body' }, content),
    );

  const displayPopover = makePopoverPanel('traffic-popover-display', 'Display & Layers', ui.displayContent);
  const paintQuickControl = controls.select('paint', { label: 'Paint (3D)', options: PAINT_OPTIONS });
  const graphicsPopover = makePopoverPanel(
    'traffic-popover-graphics',
    '3D Graphics & Look',
    h('div', { class: 'traffic-graphics-stack' }, bar.graphicsContent, paintQuickControl),
  );
  const commsPopover = makePopoverPanel('traffic-popover-comms', 'Tower Freq \u00b7 CH 3 (310.8)', commsPopoverBody);
  const settingsPopover = h('div', { class: 'traffic-popover traffic-popover-settings', hidden: true }, settingsPanel.element);

  ui.element.append(displayPopover, graphicsPopover, commsPopover, settingsPopover);

  popovers.create({
    trigger: bar.triggers.display,
    panel: displayPopover,
    scope: bar.triggers.display,
    align: 'end',
    ariaLabel: 'Display and layers',
  });
  if (bar.triggers.graphics) {
    popovers.create({
      trigger: bar.triggers.graphics,
      panel: graphicsPopover,
      scope: bar.triggers.graphics,
      align: 'end',
      ariaLabel: '3D graphics, paint and look',
    });
  }
  commsDrop = popovers.create({
    trigger: bar.triggers.comms,
    panel: commsPopover,
    scope: bar.triggers.comms,
    align: 'end',
    ariaLabel: 'Tower Frequency CH 3 (310.8)',
    onToggle: (open) => {
      if (open) updateTowerFreqDrawer(true);
    },
  });
  settingsDrop = popovers.create({
    trigger: bar.triggers.settings,
    panel: settingsPopover,
    scope: bar.triggers.settings,
    align: 'end',
    ariaLabel: 'Traffic settings',
    focusOnOpen: () => /** @type {HTMLElement | null} */ (settingsPanel.element.querySelector('.settings-filter-input')),
    onToggle: (open) => {
      if (open) {
        settingsPanel.setCollapsed(false);
        settingsPanel.refreshModified();
      }
    },
  });

  root.append(ui.element);

  const map = createMap2d(ui.canvas, {
    timers: app.scheduler,
    scene: () => {
      const built = withSiPattern(buildScene({ setup, state: visualState(), selectedRouteId, trailOf: sim.trailOf }));
      const hideLive = clock.mode === 'paused' && Boolean(hotSpotWorkspace?.shouldHideLiveAircraft?.());
      const speech = hideLive ? null : activeSpeechComms();
      return {
        ...built,
        ...(hideLive ? { aircraft: [], conflicts: [], stackedCrossings: [], trails: Object.create(null) } : {}),
        ...(speech ? { activeComms: speech } : {}),
        handles: [...grobHandles(), ...harvardHandles()],
      };
    },
    settings: () => settings.get(),
    anchor: () => setup.anchor,
    hotspotOverlay: () => hotSpotWorkspace?.overlay ?? null,
    onHotspotHover: (hit) => hotSpotWorkspace?.onMapHover?.(hit),
    onHotspotClick: (hit) => hotSpotWorkspace?.onMapClick?.(hit),
    onPhoto: (state) => {
      ui.setPhotoNote(photoCaption(state));
      ui.canvas.dataset.photoTiles = state ? `${state.ready}/${state.wanted}` : 'off'; // for the browser tests: tiles drawn / tiles asked for
    },
  });

  // ---- the 3D picture: made now, but three.js loads only when 3D is first switched on -------------
  const view3d = createView3d({
    host: ui.stage3d,
    timers: app.scheduler,
    source: {
      scene: () => {
        const built = atTrueHeight(withSiPattern(buildScene({ setup, state: visualState(), selectedRouteId, trailOf: () => [] }))); // 3D draws no trails
        const speech = activeSpeechComms();
        return speech ? { ...built, activeComms: speech } : built;
      },
      settings: () => settings.get(),
      // The 3D bar's High | Performance writes graphicsQuality here (it used to go through Traffic settings' Graphics
      // box, which moved out on 4 Oct, so the buttons did nothing: the owner's ruling).
      setSettings: (values) => settings.update(values),
      anchor: () => setup.anchor,
      time: () => {
        if (!prevPoses || clock.mode !== 'running') return sim.t;
        const tVis = Math.max(0, sim.t - (1 - clock.blend) * STEP_SEC);
        const st = cached;
        if (st?.aircraft) {
          for (let i = 0; i < st.aircraft.length; i++) {
            const ej = st.aircraft[i].ejectAt;
            if (ej && ej.t > tVis && ej.t <= sim.t) return sim.t;
          }
        }
        return tVis;
      },
    },
    onLost: () => noteAndReturnTo2d('3D stopped: the graphics were reset. Switch 3D on to start it again.'),
    onFacing: (yawDeg) => { if (shown === '3d') setupPanel.setFacing(yawDeg); }, // the wind dial turns with the 3D view
  });
  let shown = '2d'; // the picture on screen; the View setting is what the person asked for
  let wantView = '2d';
  let switching = 0; // counts switches, so a late three.js load can't undo a later choice
  let keepNote = false;

  /** A card's Camera button (the owner's ruling): the 3D view from that aircraft's front seat, switching to 3D if needed. */
  function cockpitCamera(id) {
    const st = sim.state();
    const ac = st.aircraft.find((a) => a.id === id);
    const partner = ac?.formation?.role === 'wing' && ac.formation.partnerId
      ? st.aircraft.find((a) => a.id === ac.formation.partnerId && a.status === 'flying')
      : null;
    view3d.target(id);
    view3d.setCamera({ mount: 'cockpit', aim: partner ? 'padlock_lead' : 'boresight', seat: 'front' });
    if (settings.get().view !== '3d') settings.update({ view: '3d' });
  }

  /** Layers only the 2D map draws are greyed out in 3D (labels and caution rings show in both). */
  const LAYERS_2D_ONLY = ['layerTrails', 'layerPoints', 'layerLegDistances', 'layerTurnData', 'layerBubbles', 'layerStackedCrossings'];

  /** Whichever picture is showing draws; the other does nothing, so 3D costs nothing in 2D and the reverse. */
  function redraw() {
    if (shown === '3d') view3d.requestDraw();
    else map.requestDraw();
  }

  async function applyView(want) {
    const turn = ++switching;
    wantView = want;
    if (want === '3d' && workspaceMode === 'edit') {
      // Drag handles exist on the 2D map only: switching to 3D cleanly exits Edit Pattern to Fly.
      prevViewBeforeEdit = null;
      setWorkspaceMode('fly');
    }
    if (want !== '3d') {
      shown = '2d';
      view3d.hide(); // frees the renderer, the sky, every geometry and material
      ui.setView('2d');
      setupPanel.setFacing(0); // the 2D map is north up
      for (const key of LAYERS_2D_ONLY) controls.setDisabled(key, false);
      if (!keepNote) ui.setNote3d('');
      hotSpotWorkspace?.onViewChanged?.('2d');
      syncHotSpotBarBtn();
      map.requestDraw();
      return;
    }
    ui.setNote3d('Loading 3D…');
    const result = await view3d.show();
    if (turn !== switching) {
      if (wantView !== '3d') view3d.hide(); // switched away while three.js was loading: it must not stay showing
      return;
    }
    if (!result.ok) {
      if (result.reason === 'closed' || result.reason === 'cancelled') return;
      noteAndReturnTo2d(result.reason === 'gl' ? '3D needs WebGL, which this browser does not have.' : '3D needs a connection the first time.');
      return;
    }
    ui.setNote3d('');
    shown = '3d';
    ui.setView('3d');
    hotSpotWorkspace?.onViewChanged?.('3d');
    syncHotSpotBarBtn();
    setupPanel.setFacing(view3d.facing().yawDeg);
    for (const key of LAYERS_2D_ONLY) controls.setDisabled(key, true);
    view3d.requestDraw();
  }

  /** 3D can't run: say why, put the setting back to 2D (which comes back here as a switch to 2D that keeps the note). */
  function noteAndReturnTo2d(words) {
    ui.setNote3d(words);
    keepNote = true;
    settings.update({ view: '2d' });
    keepNote = false;
  }

  // ---- keeping the screen up to date ------------------------------------------------
  const DOM_UPDATE_MIN_MS = 100; // throttle continuous playback DOM updates to 10 Hz (Z1)
  let lastDomUpdateMs = -Infinity;

  function updateDom(now = performance.now()) {
    lastDomUpdateMs = now;
    const st = state();
    bar.setState({ mode: clock.mode, clockText: clockText(clock.simTime), tally: st.tally }); // the running count at the moment shown (TR-185)
    ui.setHint(hintFor({ timeS: clock.simTime, mode: clock.mode, aircraftCount: st.aircraft.length, place }));
    aircraftPanel.update(st, { playing: clock.mode !== 'paused', now });
    updateTowerFreqDrawer();
    if (hotSpotReplayActive) hotSpotWorkspace?.onReplayTick?.(sim.t);
  }

  /** Something in the run or the setup changed: redraw, and tell the bar. */
  function changed() {
    if (replaying) return; // the run is part way through a replay: the screen keeps the moment it shows until the replay is there (then `go` calls this)
    prevPoses = null;
    cached = null;
    updateDom();
    redraw();
  }

  // The PFL circle has a row in "Routes on the map" too (the owner's ruling). It is the Layers menu's "PFL ground
  // circle" switch (layerPflCircle), so the row and the menu always agree. Colour as map2d draws it.
  const PFL_CIRCLE_ROW = 'pfl-circle';
  // The SI pattern has a row too (the owner's ruling): its line is flown, not stored (scene.js siPatternPath), so it is
  // added to the picture here. Hidden at first, so the opening picture is as it was.
  let siPatternShown = false;
  const siPatternRow = () => ({ ...SI_PATTERN, visible: siPatternShown });
  // The Grob's SI pattern has its own row (issue log G-23; the co-author's ruling), flown and
  // added the same way (scene.js grobSiPatternPath); hidden at first, like the SI pattern's.
  let grobSiPatternShown = false;
  const grobSiPatternRow = () => ({ ...GROB_SI_PATTERN, visible: grobSiPatternShown });
  // Each route's line settings from the Display box (the owner's ruling): thickness (a multiple of its usual width),
  // opacity (0-1) and whether the 3D view draws it on the ground; ×1 and 70% at first (the owner's ruling); kept for the visit.
  const LINE_DEFAULTS = Object.freeze({ lineScale: 1, lineOpacity: 0.7, onGround: false });
  const routeLines = new Map();
  const lineOf = (id) => ({ ...LINE_DEFAULTS, ...(routeLines.get(id) ?? {}) });
  function setRouteLine(id, change) {
    routeLines.set(id, { ...lineOf(id), ...change });
    redraw();
  }
  /** The 3D picture puts each aircraft at its true height for the day's temperature; the labels keep the altimeter's (TR-77). */
  function atTrueHeight(scene) {
    const leadTrueById = new Map();
    for (const ac of scene.aircraft) {
      if (ac.formation?.role === 'lead' && Number.isFinite(ac.alt)) {
        leadTrueById.set(ac.id, { ind: ac.alt, trueAlt: trueAltFt(ac.alt) });
      }
    }
    scene.aircraft = scene.aircraft.map((ac) => {
      if (!Number.isFinite(ac.alt)) return ac;
      const f = ac.formation;
      const leadInfo = f?.role === 'wing' && f.partnerId && (f.coupled || f.phase === 'rejoining' || f.phase === 'station_change')
        ? leadTrueById.get(f.partnerId)
        : null;
      // Preserve exact physical vertical step-down/offset relative to Lead in Hot (+30°C) / Cold (-30°C) air (TR-272).
      const alt = leadInfo ? (leadInfo.trueAlt + (ac.alt - leadInfo.ind)) : trueAltFt(ac.alt);
      return { ...ac, indicatedAlt: ac.alt, alt };
    });
    return scene;
  }

  let siPathCache = { key: '', path: null };
  let grobSiPathCache = { key: '', path: null };
  function withSiPattern(scene) {
    scene.selectedAircraftId = selectedAircraftId;
    if (siPatternShown) {
      // Kept until the routes, wind or options change, as the drawn routes are (scene.js drawnRoutes; TR-151).
      const key = JSON.stringify([setup.routes, setup.windFromDeg ?? 360, setup.windKt ?? 0, setup.routeOptions]);
      if (key !== siPathCache.key) siPathCache = { key, path: siPatternPath(setup.routes, setup.windFromDeg ?? 360, setup.windKt ?? 0, setup.routeOptions) };
      const path = siPathCache.path;
      if (path) scene.routes.push({ ...SI_PATTERN, visible: true, points: [], path });
    }
    if (grobSiPatternShown) {
      const key = JSON.stringify([setup.routes, setup.windFromDeg ?? 360, setup.windKt ?? 0, setup.routeOptions]);
      if (key !== grobSiPathCache.key) grobSiPathCache = { key, path: grobSiPatternPath(setup.routes, setup.windFromDeg ?? 360, setup.windKt ?? 0, setup.routeOptions) };
      const path = grobSiPathCache.path;
      if (path) scene.routes.push({ ...GROB_SI_PATTERN, visible: true, points: [], path });
    }
    scene.routes = scene.routes.map((r) => ({ ...r, ...lineOf(r.id) }));
    return scene;
  }
  const pflCircleRow = () => ({ id: PFL_CIRCLE_ROW, name: 'PFL circle', kind: 'pfl', color: '#ff9bce', visible: settings.get().layerPflCircle !== false });
  let shownPflCircle = null;

  function showRoutes() {
    const listed = setup.routes.filter((r) => r.kind !== 'split');
    const rows = routeRows(listed, simRouteOptions(setup)).map((row) => ({ ...row, line: lineOf(row.id) })); // in the run's wind: a build can fail in one wind only
    if (setup.routes.some((r) => r.id === 'PAT1') && setup.routes.some((r) => r.id === 'ENT2')) rows.push({ ...siPatternRow(), line: lineOf(SI_PATTERN.id) });
    if (setup.routes.some((r) => r.id === 'PAT1') && setup.routes.some((r) => r.id === 'ENT2') && grobRoute()) rows.push({ ...grobSiPatternRow(), line: lineOf(GROB_SI_PATTERN.id) });
    rows.push(pflCircleRow());
    shownPflCircle = settings.get().layerPflCircle !== false;
    ui.setRoutes(rows);
  }

  // ---- the Grob's design (map ticket 29; TR-178) -------------------------------------------------------------------
  function grobRoute() {
    return setup.routes.find((r) => isAstraRoute(r) && Array.isArray(r.points)) ?? null;
  }
  /** What the Grob editor shows of the Grob route in the run's wind: the build's notes and results, read from the same places the route row reads them. */
  function readGrob() {
    const route = grobRoute();
    if (!route) return null;
    const options = simRouteOptions(setup);
    // Worked out only when asked (the box reads them while it is open): a closed box costs nothing.
    return { get notes() { return designNotesOf(route, options); }, get built() { return flownBuildOf(route, options); } };
  }
  /**
   * The Grob editor's drag handles for the 2D map (ticket 31): only while its box is open (the editor says), the 2D map is
   * showing and the Grob's route is not hidden. The runway is the route's own first two points, as the design places them.
   */
  function grobHandles() {
    if (shown === '3d' || workspaceMode !== 'edit' || editing !== 'grob') return [];
    const route = grobRoute();
    if (!route || route.visible === false) return [];
    return grobEditor.handles(route.points[0], route.points[1], null, { big: true });
  }
  // ---- the Harvard's design (TR-213) ----------------------------------------------------------------------------------
  function harvardRoute() {
    return setup.routes.find(isHarvardRoute) ?? null;
  }
  /**
   * What the Harvard box shows: the flown design's flags, and from the circuit built in the run's wind (route.js: the track
   * carries them) a final turn too tight to fly (TR-171) and a miss at the window over 100 ft (TR-190's threshold).
   */
  function readHarvard() {
    const route = harvardRoute();
    if (!route) return null;
    return {
      get notes() {
        const track = routePath(route, simRouteOptions(setup)).points;
        const missFt = Number.isFinite(track.missFt) && track.missFt > 100 ? Math.round(track.missFt) : 0;
        return { flagged: harvardFor(route).flagged, tightLegs: track.tight ? [track.tight] : [], windowMissFt: missFt };
      },
      built: null,
    };
  }
  function harvardHandles() {
    if (shown === '3d' || workspaceMode !== 'edit' || (editing !== 'harvard' && editing !== 'harvard-si')) return [];
    const route = harvardRoute();
    if (!route || route.visible === false) return [];
    const si = (key) => HARVARD_SI_KEYS.includes(key);
    const only = editing === 'harvard-si' ? si : editing === 'harvard' ? (key) => !si(key) : null;
    return harvardEditor.handles(route.points[0], route.points[1], route.points, { only, big: Boolean(editing) });
  }
  /** "Fly this design" for the Harvard: Pattern 1's points move, then the run restarts from 0:00 as the Grob's does (TR-178). */
  function flyHarvardDesign(design) {
    const route = harvardRoute();
    if (!route) return false;
    route.design = design;
    placeHarvardPoints(setup.routes);
    resetRun();
    routesChanged();
    toast('Harvard design changed: run restarted from 0:00, same traffic and seeds.');
    return true;
  }

  let toastTimer = null;
  /**
   * "Fly this design": the design goes on the Grob route and the run starts again from 0:00 with the same traffic, spawn
   * times and seeds, exactly as the bar's Reset does (resetRun: the aircraft go back to their starts and the dice start
   * again from the seed), so the conflicts seen come only from the change (TR-178). The run in progress is lost.
   */
  function flyGrobDesign(design) {
    const route = grobRoute();
    if (!route) return false;
    route.design = design;
    placeAstraPoints(setup.routes); // the route's points where the design puts them, before the aircraft go back to their starts
    resetRun();
    routesChanged(); // the history is from the old design; the routes list, the aircraft list and the picture follow
    toast('Design changed: run restarted from 0:00, same traffic and seeds.');
    return true;
  }

  /** Reads the live setup's active policy overrides, or null when every knob is at POLICY_DEFAULTS (TR-275). */
  function activeSetupPolicy() {
    const norm = normalizePolicy({
      finalSpacingFt: setup.finalSpacingFt,
      dissimilarFinalSpacingFt: setup.dissimilarFinalSpacingFt,
      grobStraightInSpacingFt: setup.grobStraightInSpacingFt,
      harvardLaterBreak: setup.harvardLaterBreak,
      towerGrobSiPolicy: setup.towerGrobSiPolicy,
      towerGrobSiCircuitCap: setup.towerGrobSiCircuitCap,
      grobExtendUnderHarvardFinal: setup.grobExtendUnderHarvardFinal,
      towerEarlyPflHold: setup.towerEarlyPflHold,
      climbOutOvertakePolicy: setup.climbOutOvertakePolicy,
    });
    return isDefaultPolicy(norm) ? null : norm;
  }

  /**
   * 1-click "Fly Design" Pilot-in-the-Loop bridge from the Hot-Spot Comparison Shelf (TR-275, Spec 4.24):
   * vets untrusted Grob/Harvard designs and normalizes policy overrides, restores published baseline route points
   * before applying custom designs, syncs overlapping settings without double-restarting, exits active replay if
   * running, and restarts the live sim once from 0:00.
   */
  function applyCandidateDesigns({
    astraDesign = null,
    harvardDesign = null,
    policy = null,
    label = '',
    scenarioId = null,
    seed = null,
    minGrobs = 0,
    silentToast = false,
  } = {}) {
    const cleanLabel = typeof label === 'string' && label.trim() ? label.trim() : 'Shelf run';
    let vettedAstra = null;
    if (astraDesign != null) {
      const v = vetDesign(astraDesign, astraDesign?.name || cleanLabel, GROB_DESIGNS);
      if (!v.ok) return { ok: false, message: v.message || 'Invalid Grob design.' };
      vettedAstra = v.design;
    }
    let vettedHarvard = null;
    if (harvardDesign != null) {
      const v = vetDesign(harvardDesign, harvardDesign?.name || cleanLabel, HARVARD_DESIGNS);
      if (!v.ok) return { ok: false, message: v.message || 'Invalid Harvard design.' };
      vettedHarvard = v.design;
    }
    const normPolicy = normalizePolicy(policy);
    const hasCustomPolicy = !isDefaultPolicy(normPolicy);

    if (!scenarioId) activePatternDesignId = null;

    cancelReplay();
    stopFrames?.();
    stopFrames = null;
    busyGrobsRestart?.();
    busyGrobsRestart = null;

    const wasReplay = hotSpotReplayActive;
    if (wasReplay) {
      hotSpotReplayActive = false;
      hotSpotReplayFloorStep = 0;
      hotSpotReplaySavedSnap = null;
      hotSpotReplayApplier = null;
      hotSpotReplaySettingsGuard = null;
      hotSpotReplayTargetId = null;
      hotSpotReplayPartnerId = null;
      selectedAircraftId = null;
      hotSpotReplayMod?.clearReplayStudyFlags?.(setup);
      hotSpotWorkspace?.clearActiveReplay?.();
    }

    // Restore published Moose Jaw baseline coordinates (preserving per-route visibility toggles) so switching
    // from a custom Harvard/Grob design back to Baseline never leaves stale perch/ENT2 shifts.
    const visById = new Map(setup.routes.map((r) => [r.id, r.visible]));
    setup.routes = structuredClone(start.profile.routes);
    for (const r of setup.routes) {
      if (visById.has(r.id)) r.visible = visById.get(r.id);
    }

    const gRoute = grobRoute();
    const hRoute = harvardRoute();
    if (gRoute) {
      if (vettedAstra) gRoute.design = vettedAstra;
      else delete gRoute.design;
    }
    if (hRoute) {
      if (vettedHarvard) hRoute.design = vettedHarvard;
      else delete hRoute.design;
    }

    // Sync the two policy keys exposed in Traffic settings without triggering a second restart in settings.subscribe.
    inHotSpotReplayApply = true;
    try {
      settings.update({
        grobStraightInSpacingFt: within(normPolicy.grobStraightInSpacingFt, LIMITS.grobStraightInSpacingFt, DEFAULTS.grobStraightInSpacingFt),
        harvardLaterBreak: normPolicy.harvardLaterBreak,
      });
    } finally {
      inHotSpotReplayApply = false;
    }

    if (wasReplay) {
      applyToSetup(setup, settings.get());
      syncPilotSetup(settings.get());
    }

    // Write all 10 normalized policy fields onto setup after any applyToSetup call so nothing wipes them.
    setup.finalSpacingFt = normPolicy.finalSpacingFt;
    setup.dissimilarFinalSpacingFt = normPolicy.dissimilarFinalSpacingFt;
    setup.grobStraightInSpacingFt = normPolicy.grobStraightInSpacingFt;
    setup.harvardLaterBreak = normPolicy.harvardLaterBreak;
    setup.towerGrobSiPolicy = normPolicy.towerGrobSiPolicy;
    setup.towerGrobSiCircuitCap = normPolicy.towerGrobSiCircuitCap;
    setup.grobExtendUnderHarvardFinal = normPolicy.grobExtendUnderHarvardFinal;
    setup.towerEarlyPflHold = normPolicy.towerEarlyPflHold;
    setup.climbOutOvertakePolicy = normPolicy.climbOutOvertakePolicy;
    setup.towerCheckOhbForGrobSi = normPolicy.towerGrobSiPolicy === 'si_plus_ohb_predict' && setup.proceduresOnly !== true;

    // Place custom/baseline route points in the exact sim.js createSim order: Harvard -> SI descent -> Grob.
    if (hRoute?.design) placeHarvardPoints(setup.routes);
    placeStraightInDescent(setup.routes);
    placeAstraPoints(setup.routes);

    if (scenarioId) {
      const useSeed = Number.isFinite(seed) ? seed : (scenarioNow.seed ?? start.profile.seed ?? 1);
      setup.pilotSeed = useSeed;
      syncPilotSetup(settings.get());
      setup.aircraft = scenarioAircraftNow(scenarioId, useSeed, minGrobs);
      sim.rebuild({ seed: useSeed });
      if (wasReplay && shown === '3d') view3d.target(null);
    } else if (wasReplay) {
      scenarioNow = { id: 'busy', seed: start.profile.seed ?? 1 };
      setup.pilotSeed = scenarioNow.seed;
      setup.aircraft = scenarioAircraftNow('busy', scenarioNow.seed);
      sim.rebuild({ seed: scenarioNow.seed });
      setupPanel.setActive('busy');
      if (shown === '3d') view3d.target(null);
    } else {
      sim.rebuild({ seed: scenarioNow.seed ?? start.profile.seed ?? 1 });
    }

    // Restart live sim ONCE cleanly from 0:00 and refresh pattern editors, routes, and 2D/3D views.
    sim.forgetHistory();
    clock.reset();
    showRoutes();
    refreshPatternEditors();
    aircraftPanel.routesChanged();
    syncHotSpotBarBtn();
    changed();

    const parts = [];
    if (vettedAstra) parts.push('Grob');
    if (vettedHarvard) parts.push('Harvard');
    if (hasCustomPolicy) parts.push('policy');
    const summary = parts.length > 0
      ? `Flying "${cleanLabel}" (${parts.join(' + ')}) from 0:00.`
      : `Restored published Baseline ("${cleanLabel}") from 0:00.`;
    if (!silentToast) toast(summary);
    return { ok: true, message: summary };
  }

  /** A short line over the map for 4 s (a restart says so). */
  function toast(words) {
    ui.setToast(words);
    toastTimer?.();
    toastTimer = app.scheduler.after(4000, () => ui.setToast(''));
  }

  /** How many Grobs the Busy circuit adds (TR-186 (20)): the setting, held to its range. */
  function busyGrobsOf(values) {
    return Math.round(within(values.busyGrobs, LIMITS.busyGrobs, DEFAULTS.busyGrobs));
  }

  /** A route's row was pressed: its line shows or hides on the map (the owner's ruling). Only the picture changes; the aircraft on it fly on. */
  function toggleRoute(id) {
    if (id === SI_PATTERN.id) {
      siPatternShown = !siPatternShown;
      showRoutes();
      redraw();
      return;
    }
    if (id === GROB_SI_PATTERN.id) {
      grobSiPatternShown = !grobSiPatternShown;
      showRoutes();
      redraw();
      return;
    }
    if (id === PFL_CIRCLE_ROW) {
      settings.update({ layerPflCircle: settings.get().layerPflCircle === false }); // the subscriber redraws and updates the row
      return;
    }
    const route = setup.routes.find((r) => r.id === id);
    if (!route || route.kind === 'split') return;
    route.visible = route.visible === false;
    showRoutes();
    redraw();
  }

  /** Routes, names, links or points were added or changed: the lists follow, and the picture. */
  function routesChanged() {
    sim.forgetHistory(); // a route added, deleted or re-linked changes the run: going back flies the new setup from 0
    showRoutes();
    aircraftPanel.routesChanged();
    changed();
  }

  /**
   * A scenario's aircraft for the routes on screen. Busy circuit's straight-in is timed for 260°T at 15 kt; in any
   * other wind it is timed again so it still meets the overhead aircraft in its final turn (scenario-timing.js,
   * under a second).
   */
  function scenarioAircraftNow(id, seed, minGrobs = 0) {
    // The scenarios' own aircraft are all CT-156 (spec 4.19 item 6: no Mixed scenario yet, TR-161), whatever Type the
    // spawner shows; the type of a type-only route (the Astra pattern) never takes part, except the Busy circuit's Grobs.
    const spawnType = settings.get().spawnType;
    // Busy circuit's Grobs, on their own pattern, as many as "Busy circuit: Grobs" says (TR-186 (20); map ticket 26).
    const grobs = Math.max(minGrobs, busyGrobsOf(settings.get()));
    const list = scenarioAircraft(id, { routes: setup.routes.filter((r) => r.kind !== 'split'), builtIn: BUILT_IN[0].profile.aircraft, seed, type: hasOwnPattern(spawnType) ? 'CT-156' : spawnType, grobs });
    const inbound = list.find((a) => a.routeId === 'ENT2' && a.startsAtSec === BUSY_STRAIGHT_IN_SEC);
    const overhead = list.find((a) => a.routeId === 'PAT1' && a.startIndex === 8 && !a.area);
    const usual = setup.windFromDeg === 260 && setup.windKt === 15;
    if (id === 'busy' && inbound && overhead && !usual) inbound.startsAtSec = straightInDelaySec(setup, overhead, inbound).delaySec;
    return list;
  }

  /**
   * A scenario button: its aircraft replace the run's, on the routes already on screen, paused at 0:00.
   * Choosing a nested TR-277 Pattern Design applies its vetted Grob/Harvard geometry & Tower policy and spawns
   * a mixed busy wave; switching back to a standard scenario cleanly restores Published CYMJ baseline (TR-282).
   */
  function loadScenario(id) {
    const seed = Math.floor(Math.random() * 2 ** 31); // Random, Busy circuit, and Pattern Designs get a repeatable seed
    if (isPatternDesignId(id)) {
      const design = patternDesignById(id);
      if (!design) return;
      activePatternDesignId = id;
      scenarioNow = { id, seed };
      const res = applyCandidateDesigns({
        astraDesign: design.astraDesign,
        harvardDesign: design.harvardDesign,
        policy: design.policy,
        label: design.shortLabel,
        scenarioId: 'busy',
        seed,
        minGrobs: 4,
        silentToast: true,
      });
      if (!res.ok) {
        toast(res.message || 'Could not load pattern design.');
        return;
      }
      setupPanel.setActive(id);
      toast(`Flying "${design.shortLabel}" — press Briefing for the visual slide.`);
      return;
    }

    if (activePatternDesignId !== null) {
      activePatternDesignId = null;
      scenarioNow = { id, seed };
      applyCandidateDesigns({
        astraDesign: null,
        harvardDesign: null,
        policy: null,
        label: 'Published CYMJ',
        scenarioId: id,
        seed,
        silentToast: true,
      });
      setupPanel.setActive(id);
      toast('Restored Published CYMJ baseline.');
      return;
    }

    cancelReplay();
    stopFrames?.();
    stopFrames = null;
    if (hotSpotReplayActive) {
      hotSpotReplayActive = false;
      hotSpotReplayFloorStep = 0;
      hotSpotReplaySavedSnap = null;
      hotSpotReplayApplier = null;
      hotSpotReplaySettingsGuard = null;
      hotSpotReplayTargetId = null;
      hotSpotReplayPartnerId = null;
      hotSpotReplayMod?.clearReplayStudyFlags?.(setup);
      hotSpotWorkspace?.clearActiveReplay?.();
      applyToSetup(setup, settings.get());
      syncPilotSetup(settings.get());
      syncHotSpotBarBtn();
    }
    scenarioNow = { id, seed };
    setup.pilotSeed = seed;
    syncPilotSetup(settings.get());
    setup.aircraft = scenarioAircraftNow(id, seed);
    sim.rebuild();
    clock.reset();
    setupPanel.setActive(id);
    aircraftPanel.routesChanged();
    changed();
  }

  // ---- playback ----------------------------------------------------------------------
  // If a frame throws, the run is paused first so the bar never says Running over a stopped sim; the error still surfaces.
  // After an edit of a route, a point or an option the snapshots are stale, and the first step back flies the run again
  // from 0 (0.6 s for an hour of the built-in setup, about 5 s at 30 aircraft). A stretch over 200 s of sim time says
  // "Replaying…" in the bar and is flown a slice at a time, a few milliseconds of each frame, so the page stays alive
  // (RW-03). Presses meanwhile (Play, Pause, Space, Rewind, ±10 s) are ignored, except Reset and Load, which drop the replay.
  const REPLAY_NOTICE_STEPS = 4000; // 200 s of sim time, about 30 ms at 7 aircraft
  const REPLAY_SLICE_STEPS = 25; // 1.25 s of sim time: about 2 ms at 30 aircraft, 12 ms at 200
  const REPLAY_FRAME_MS = 8; // how long one frame works on the replay before it lets the page draw
  let replaying = false;
  let stopReplay = null;
  function cancelReplay() {
    stopReplay?.();
    stopReplay = null;
    if (replaying) {
      replaying = false;
      bar.setState({ note: null });
    }
  }
  /** Gets the run to `targetStep` (which `go` then settles on: it must find the run there, or be able to fly there itself), saying "Replaying…" and flying it in frames when it is long. */
  function afterNotice(targetStep, go) {
    if (replaying) return;
    if (sim.replayCost(targetStep) <= REPLAY_NOTICE_STEPS) return go();
    replaying = true;
    bar.setState({ note: 'Replaying…' });
    stopReplay = app.scheduler.frame(() => {
      try {
        const began = performance.now();
        let there = false;
        while (!there && performance.now() - began < REPLAY_FRAME_MS) there = sim.seekStepsSlice(targetStep, REPLAY_SLICE_STEPS);
        if (!there) return;
        cancelReplay();
        go();
      } catch (err) {
        cancelReplay();
        pause();
        throw err;
      }
    });
  }

  const onFrame = pauseOnThrow((dtMs) => {
    if (replaying) return;
    if (hotSpotReplayActive && clock.mode === 'rewinding') {
      const floorSec = hotSpotReplayFloorStep * 0.05;
      hotSpotRewindTarget = Math.max(floorSec, hotSpotRewindTarget - (dtMs / 1000) * clock.speed);
      const wantStep = Math.max(hotSpotReplayFloorStep, Math.round(hotSpotRewindTarget / 0.05));
      if (wantStep <= hotSpotReplayFloorStep) {
        if (hotSpotReplaySavedSnap) {
          sim.restore(hotSpotReplaySavedSnap);
          hotSpotReplayApplier?.reset();
        } else if (sim.steps > hotSpotReplayFloorStep) {
          clock.seekSteps(hotSpotReplayFloorStep);
        }
        hotSpotReplayPlayTarget = sim.t;
        pause();
        toast('At start of Hot-Spot Replay.');
        return;
      }
      if (wantStep < sim.steps) {
        sim.seekSteps(wantStep);
        hotSpotReplayPlayTarget = sim.t;
        changed();
      }
      return;
    }
    if (hotSpotReplayActive && clock.mode === 'running' && hotSpotReplayApplier) {
      if (dtMs > 0) {
        hotSpotReplayPlayTarget = Math.min(hotSpotReplayPlayTarget + (dtMs / 1000) * clock.speed, sim.t + 2);
        const moved = hotSpotReplayApplier.stepTo(hotSpotReplayPlayTarget) > 0;
        if (moved) changed();
      }
      return;
    }
    const moved = clock.tick(dtMs, { beforeLastStep: capturePrevPoses });
    if (clock.mode === 'paused') pause(); // a rewind that reached 0:00 stops itself
    else if (moved) {
      cached = null;
      const now = performance.now();
      if (now - lastDomUpdateMs >= DOM_UPDATE_MIN_MS) updateDom(now);
      redraw();
    } else if (clock.mode === 'running' && prevPoses) {
      redraw();
    }
  }, () => pause());

  function startFrames() {
    stopFrames?.();
    stopFrames = app.scheduler.frame(onFrame);
  }

  function play() {
    if (replaying || clock.mode === 'running') return; // a replay is on its way to a step: the move that follows it sets the mode
    if (hotSpotReplayActive && hotSpotReplayApplier) {
      hotSpotReplayApplier.reconcileAfterRewind();
    }
    hotSpotReplayPlayTarget = sim.t;
    clock.play();
    startFrames();
    changed();
  }

  /** Rewind plays the run backward at the playback speed, until 0:00 (or replay start) or Pause. */
  function rewind() {
    if (clock.mode === 'rewinding') return;
    if (hotSpotReplayActive && sim.steps <= hotSpotReplayFloorStep) {
      toast('At start of Hot-Spot Replay.');
      return;
    }
    const minStep = hotSpotReplayActive ? hotSpotReplayFloorStep : 0;
    const back = Math.max(minStep, sim.steps - 1);
    afterNotice(back, () => {
      sim.seekSteps(back); // the first step back, which after an edit is the replay from 0; the frames then find snapshots
      hotSpotRewindTarget = sim.t;
      hotSpotReplayPlayTarget = sim.t;
      clock.rewind();
      startFrames();
      changed();
    });
  }

  function pause() {
    if (replaying) return;
    stopFrames?.();
    stopFrames = null;
    clock.pause();
    changed();
  }

  /** -10 s and +10 s (the buttons, [ and ]): 10 s of sim time exactly, at any speed. Playing carries on; a rewind stops. */
  function stepBy(seconds) {
    if (hotSpotReplayActive && seconds < 0 && sim.steps <= hotSpotReplayFloorStep) {
      toast('At start of Hot-Spot Replay.');
      return;
    }
    const minStep = hotSpotReplayActive ? hotSpotReplayFloorStep : 0;
    const wanted = Math.max(minStep, sim.steps + Math.sign(seconds) * TEN_SECONDS_STEPS);
    afterNotice(wanted, () => {
      const wasRewinding = clock.mode === 'rewinding';
      if (hotSpotReplayActive && hotSpotReplayApplier) {
        hotSpotReplayApplier.seekSteps(wanted);
        hotSpotReplayPlayTarget = sim.t;
        hotSpotRewindTarget = sim.t;
        if (wasRewinding) clock.pause();
      } else {
        clock.seekSteps(wanted);
      }
      if (wasRewinding) {
        stopFrames?.();
        stopFrames = null;
      }
      changed();
    });
  }

  function resetRun() {
    cancelReplay();
    stopFrames?.();
    stopFrames = null;
    if (hotSpotReplayActive && hotSpotReplaySavedSnap) {
      sim.restore(hotSpotReplaySavedSnap);
      hotSpotReplayApplier?.reset();
      hotSpotRewindTarget = sim.t;
      hotSpotReplayPlayTarget = sim.t;
      clock.pause();
      cached = null;
      changed();
      toast('Hot-Spot Replay reset to start.');
      return;
    }
    clock.reset();
    changed();
  }

  // Any setting change reaches the engine's setup and the picture; the speed goes to the clock.
  let graphicsWas = settings.get().graphicsQuality;
  let busyGrobsWas = busyGrobsOf(settings.get());
  let busyGrobsRestart = null; // the pending restart after "Busy circuit: Grobs" changes (cancel function), or null
  let lastPilotProfile = settings.get().pilotProfile;
  let lastAnnexJRadio = settings.get().annexJRadio === true;
  let lastVhfClearanceQueue = settings.get().vhfClearanceQueue === true;
  let inPilotSmartSync = false;
  const BUSY_GROBS_SETTLE_MS = 700; // how long the number rests before the run restarts (a screen choice)
  const stopSettings = settings.subscribe((values) => {
    // Graphics (TR-152): the 3D canvas keeps its edge smoothing from when it started, so a switch reloads the page, as the
    // Formation sim's does (the owner's ruling). The setting is saved first; the flight starts over.
    if (values.graphicsQuality !== graphicsWas) {
      graphicsWas = values.graphicsQuality;
      app.storage?.set?.('graphicsQuality', values.graphicsQuality);
      app.scheduler.after(50, () => globalThis.location?.reload());
      return;
    }
    if (inHotSpotReplayApply) {
      busyGrobsWas = busyGrobsOf(values);
      lastPilotProfile = values.pilotProfile;
      lastAnnexJRadio = values.annexJRadio === true;
      lastVhfClearanceQueue = values.vhfClearanceQueue === true;
      clock.setSpeed(values.speed);
      bar.setState({ speed: values.speed });
      if (values.view !== wantView) applyView(values.view);
      return;
    }
    // Coupled CH 3 queue UX (TR-264): enabling vhfClearanceQueue auto-enables annexJRadio; disabling annexJRadio auto-disables vhfClearanceQueue.
    if (!inPilotSmartSync) {
      const nextAnnexJ = values.annexJRadio === true;
      const nextQueue = values.vhfClearanceQueue === true;
      if (nextQueue && !lastVhfClearanceQueue && !nextAnnexJ) {
        lastAnnexJRadio = true;
        lastVhfClearanceQueue = true;
        inPilotSmartSync = true;
        try {
          settings.update({ annexJRadio: true });
        } finally {
          inPilotSmartSync = false;
        }
        return;
      }
      if (!nextAnnexJ && lastAnnexJRadio && nextQueue) {
        lastAnnexJRadio = false;
        lastVhfClearanceQueue = false;
        inPilotSmartSync = true;
        try {
          settings.update({ vhfClearanceQueue: false });
        } finally {
          inPilotSmartSync = false;
        }
        return;
      }
      lastAnnexJRadio = nextAnnexJ;
      lastVhfClearanceQueue = nextQueue;
    }
    // Smart Pilot Profile UX (TR-259): switching from Ideal -> any non-ideal profile auto-enables both A/B switches
    // when both are false; switching back to Ideal disables both and clears per-aircraft overrides.
    if (!inPilotSmartSync && values.pilotProfile !== lastPilotProfile) {
      const prevProfile = lastPilotProfile;
      lastPilotProfile = values.pilotProfile;
      if (prevProfile === 'ideal' && values.pilotProfile !== 'ideal' && !values.flyingDeviations && !values.oodaPerception) {
        inPilotSmartSync = true;
        try {
          settings.update({ flyingDeviations: true, oodaPerception: true });
        } finally {
          inPilotSmartSync = false;
        }
        return;
      }
      if (values.pilotProfile === 'ideal') {
        if (setup.pilotOverrides) delete setup.pilotOverrides;
        if (values.flyingDeviations || values.oodaPerception) {
          inPilotSmartSync = true;
          try {
            settings.update({ flyingDeviations: false, oodaPerception: false });
          } finally {
            inPilotSmartSync = false;
          }
          return;
        }
      }
    }
    if (hotSpotReplayActive) {
      if (simSettingsSig(values) === hotSpotReplaySettingsGuard) {
        // Pure playback / display change (speed, 2D/3D toggle, layers, photo, scale, speech bubbles): preserve replay!
        busyGrobsWas = busyGrobsOf(values);
        clock.setSpeed(values.speed);
        bar.setState({ speed: values.speed });
        if (values.view !== wantView) applyView(values.view);
        if ((values.layerPflCircle !== false) !== shownPflCircle) showRoutes();
        changed();
        return;
      }
      // User explicitly changed wind, temperature, procedures, deconfliction, or Pilot OODA: leave replay cleanly.
      hotSpotReplayActive = false;
      hotSpotReplayFloorStep = 0;
      hotSpotReplaySavedSnap = null;
      hotSpotReplayApplier = null;
      hotSpotReplaySettingsGuard = null;
      hotSpotReplayTargetId = null;
      hotSpotReplayPartnerId = null;
      hotSpotReplayMod?.clearReplayStudyFlags?.(setup);
      hotSpotWorkspace?.clearActiveReplay?.();
      syncHotSpotBarBtn();
    }
    const beforeOpts = JSON.stringify(setup.routeOptions);
    const beforeWind = `${setup.windFromDeg}_${setup.windKt}`;
    const deconflictKey = () => `${setup.deconflict}_${setup.plannedStackNoMove}_${setup.grobInitialMoveOver}_${setup.siCatchUpLowApproach}_${setup.grobLaterBreakFromRollout}_${setup.harvardLaterBreak}`;
    const beforeDeconflict = deconflictKey(), beforeRandomize = `${setup.randomize}_${setup.randomizeSharePct}`, beforeTemp = setup.fieldTempC;
    const beforeLimits = JSON.stringify([setup.conflictLimits, setup.stackedLimits]); // the conflicts and stacked crossings a run records (ticket 36 review)
    const beforePfl = JSON.stringify(setup.pfl);
    const beforeProcedures = setup.proceduresOnly === true;
    const beforePilot = `${setup.pilotProfile}_${setup.flyingDeviations}_${setup.oodaPerception}_${setup.annexJRadio}_${setup.vhfClearanceQueue}`;
    applyToSetup(setup, values);
    syncPilotSetup(values);
    if (JSON.stringify(setup.routeOptions) !== beforeOpts || `${setup.windFromDeg}_${setup.windKt}` !== beforeWind || deconflictKey() !== beforeDeconflict || `${setup.randomize}_${setup.randomizeSharePct}` !== beforeRandomize || setup.fieldTempC !== beforeTemp || JSON.stringify([setup.conflictLimits, setup.stackedLimits]) !== beforeLimits || JSON.stringify(setup.pfl) !== beforePfl || `${setup.pilotProfile}_${setup.flyingDeviations}_${setup.oodaPerception}_${setup.annexJRadio}_${setup.vhfClearanceQueue}` !== beforePilot) {
      sim.forgetHistory(); // the turns and flight are flown differently now
      showRoutes(); // a design's "not offered" note can follow the wind
      refreshPatternEditors();
    }
    // "Busy circuit: Grobs" changed while the Busy circuit is loaded: the same picture (same seed) with the new number of
    // Grobs, from 0:00 (TR-186 (20)). "Procedures only" flipped: the run starts again from 0:00 with the same traffic and
    // seeds, as a design change does (TR-178), so its running count is all under the one setting (map ticket 26).
    const grobsNow = busyGrobsOf(values);
    const grobsChanged = grobsNow !== busyGrobsWas;
    busyGrobsWas = grobsNow;
    if (grobsChanged && scenarioNow?.id === 'busy') {
      // Typing "12" passes through "1": the restart waits until the number has rested (a screen choice), so it happens once.
      busyGrobsRestart?.();
      busyGrobsRestart = app.scheduler.after(BUSY_GROBS_SETTLE_MS, () => {
        busyGrobsRestart = null;
        if (scenarioNow?.id !== 'busy') return;
        const n = busyGrobsOf(settings.get());
        cancelReplay();
        setup.aircraft = scenarioAircraftNow('busy', scenarioNow.seed);
        sim.rebuild();
        resetRun();
        aircraftPanel.routesChanged();
        toast(`Busy circuit with ${n} Grob${n === 1 ? '' : 's'}: run restarted from 0:00.`);
      });
    } else if ((setup.proceduresOnly === true) !== beforeProcedures) {
      resetRun();
      toast(`Procedures only ${setup.proceduresOnly ? 'on' : 'off'}: run restarted from 0:00, same traffic and seeds.`);
    }
    clock.setSpeed(values.speed);
    bar.setState({ speed: values.speed });
    if (values.view !== wantView) applyView(values.view);
    if ((values.layerPflCircle !== false) !== shownPflCircle) showRoutes(); // the Layers menu switched the PFL circle
    changed();
  });

  // The stylesheet decides the map's size, so the first fit waits for it.
  const ready = () => { if (!unmounted) map.fit(); };
  if (stylesheet.sheet) ready();
  else {
    stylesheet.addEventListener('load', ready, { once: true });
    stylesheet.addEventListener('error', ready, { once: true });
  }
  // It opens in the view the settings start with: 3D on Performance (the owner's ruling).
  if (settings.get().view !== wantView) applyView(settings.get().view);

  // Space plays or pauses, Home resets, [ and ] step back and ahead 10 s: only while the Traffic Sim is open and
  // never while typing (app.keys). The bracket keys are matched by the character and by the key's place, for other layouts.
  const back10 = () => stepBy(-10);
  const ahead10 = () => stepBy(10);
  app.keys({
    Space: () => (clock.mode === 'paused' ? play() : pause()),
    Home: resetRun,
    '[': back10,
    ']': ahead10,
    BracketLeft: back10,
    BracketRight: ahead10,
    h: () => setCleanView(!cleanView),
    H: () => setCleanView(!cleanView),
    KeyH: () => setCleanView(!cleanView),
  });

  app.reportContext?.(() => {
    const s = settings.get();
    const st = state();
    const windMag = String(trueToMagnetic(s.windFromDeg)).padStart(3, '0');
    const tempC = Number.isFinite(setup.fieldTempC) ? setup.fieldTempC : s.fieldTempC;
    return {
      scenario: scenarioNow?.id ?? 'custom',
      design: activePatternDesignId ?? 'Published CYMJ',
      runway: s.runway,
      wind: `${windMag}°M / ${s.windKt} kt`,
      weather: `${s.weather} (${tempC}°C)`,
      view: `${shown} (${s.graphicsQuality})`,
      mode: workspaceMode,
      pilotProfile: s.pilotProfile,
      simTime: clockText(clock.simTime),
      aircraft: st.aircraft.length,
    };
  });

  bar.setState({ speed: settings.get().speed });
  showRoutes();
  changed();

  if (typeof window !== 'undefined') {
    window.__traffic = {
      sim,
      clock,
      setup,
      settings,
      map,
      view3d,
      play,
      pause,
      loadScenario,
      setAircraft: (aircraftList, seed = 3) => {
        scenarioNow = null;
        setup.aircraft = aircraftList;
        setup.deconflict = true;
        sim.rebuild({ seed });
        clock.reset();
        changed();
      },
      /** Picks an aircraft as its card does (its aim line and caution ring show): for the home-page clip's recorder. */
      select: (id) => {
        selectedAircraftId = id;
        changed();
      },
      seek: (t) => {
        clock.pause();
        clock.seek(t);
        cached = null;
        changed();
      },
    };
  }

  return () => {
    unmounted = true;
    hotSpotWorkspace?.dispose();
    hotSpotWorkspace = null;
    ui.setHotSpotModeAvailable(false);
    if (typeof window !== 'undefined' && window.__traffic?.sim === sim) {
      delete window.__traffic;
    }
    stopReplay?.();
    stopFrames?.();
    stopSettings();
    popovers.dispose();
    bar.dispose();
    ui.dispose();
    settingsPanel.dispose();
    briefingDialog.dispose();
    setupPanel.dispose();
    controls.dispose();
    view3d.dispose(); // three.js, the renderer and everything drawn with it
    map.dispose();
    stylesheet.remove();
  };
}

export default { id: 'traffic', title: 'Traffic Pattern Sim', mount };
