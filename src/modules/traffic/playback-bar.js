// The bar above the map (specs/SPEC-traffic.md: The screen, R22, R3). Row one
// is the clock: Play or Pause, Rewind, -10 s, +10 s, Reset, the speed, the sim
// time and Running / Paused / Rewinding. Row two is the view: the wind boxes,
// the 2D | 3D switch, the Fit menu (Fit pattern, Fit all routes) and the Layers menu: the three
// presets, then every layer under More (the owner's ruling). The runway list is built here but sits in the
// Setup column (`runway`).
//
// It shows what it is told and calls back when something is pressed; it never
// runs the sim. Wind, layers and the 2D | 3D choice are settings, so they go
// through the ui-kit controls (with the number rule) and the module reads
// them from its settings. A control whose feature isn't on the screen yet is
// left out rather than shown doing nothing (R3): Rewind and the ±10 s steps
// when their callbacks aren't given, and the wind boxes, the 3D switch, the photo
// and Engine-out reach layers when `available` doesn't say they exist.
import { h } from '../../ui-kit/dom.js';
import { createPillGroup } from '../../ui-kit/camera-bar.js';
import { ct156LookControls } from '../../ui-kit/ct156-look-settings.js';
import { DEFAULTS, SPEEDS, LIMITS, RUNWAYS, DEFAULT_RUNWAY } from './defaults.js';
import { TRAFFIC_VERSION } from './version.js';
import { trueToMagnetic, magneticToTrue } from './airfield.js';

/** The layers, in the order the Layers menu lists them (the spec's Layers row). `needs` is a feature that has to exist. */
export const LAYER_ITEMS = Object.freeze([
  // "(2D)": only the 2D map draws it. The PFL ground circle is switched from the Routes on the map list (the owner's ruling).
  { key: 'layerTrails', label: 'Trails (2D)' },
  { key: 'layerLabels', label: 'Height and speed labels' },
  { key: 'layerPoints', label: 'Route points (2D)' },
  { key: 'layerLegDistances', label: 'Leg distances (2D)' },
  { key: 'layerTurnData', label: 'Turn data, radius and bank (2D)' },
  { key: 'layerBubbles', label: 'Conflict bubbles (2D)' },
  { key: 'layerCautionRings', label: 'Caution rings' },
  { key: 'layerStackedCrossings', label: 'Stacked crossings (2D)' },
  { key: 'layerHeightLines', label: 'Height drop lines (3D)', needs: 'view3d' },
  { key: 'layerWindTrack', label: 'Wind-adjusted track', needs: 'windTrack' },
  { key: 'layerSmmReference', label: 'SMM calm reference', needs: 'windTrack' },
  { key: 'layerPhoto', label: 'Satellite photo', needs: 'photo' },
  { key: 'layerEngineReach', label: 'Engine-out reach (glide circle)', needs: 'reach' },
  { key: 'layerWindow', label: 'The window and 3° intercept (3D)', needs: 'view3d' },
  { key: 'layerAimLine', label: 'Aim line / velocity vector (3D)', needs: 'view3d' },
]);

/** The layers to list, leaving out those whose feature isn't built yet: available = { photo, reach }. */
export const layerItems = (available = {}) => LAYER_ITEMS.filter((item) => !item.needs || available[item.needs] === true);

/** The 3 master layer presets. */
export const LAYER_PRESETS = Object.freeze({
  cleanOperational: Object.freeze({
    id: 'cleanOperational',
    label: 'Clean Operational',
    layers: Object.freeze({
      layerTrails: false,
      layerLabels: true,
      layerPoints: false,
      layerLegDistances: false,
      layerTurnData: false,
      layerBubbles: false,
      layerCautionRings: true, // round the selected aircraft only, so it adds no clutter (the owner's ruling)
      layerStackedCrossings: true,
      layerHeightLines: true, // the 3D view's height drop lines (the owner's ruling)
      layerWindTrack: true,
      layerSmmReference: false,
      layerPhoto: true,
      layerEngineReach: true, // the PFL glide circle, selected aircraft only (the owner's ruling)
      layerWindow: true,
      layerAimLine: true,
    }),
  }),
  standardTraining: Object.freeze({
    id: 'standardTraining',
    label: 'Standard Training',
    default: true,
    layers: Object.freeze({
      layerTrails: true,
      layerLabels: true,
      layerPoints: true,
      layerLegDistances: false,
      layerTurnData: false,
      layerBubbles: false,
      layerCautionRings: true,
      layerStackedCrossings: true,
      layerHeightLines: false,
      layerWindTrack: true,
      layerSmmReference: true,
      layerPhoto: true,
      layerEngineReach: true, // the PFL glide circle, shown since it was built (the owner's ruling: keep it as a tick)
      layerWindow: true,
      layerAimLine: true,
    }),
  }),
  fullTelemetry: Object.freeze({
    id: 'fullTelemetry',
    label: 'Full Telemetry',
    layers: Object.freeze({
      layerTrails: true,
      layerLabels: true,
      layerPoints: true,
      layerLegDistances: true,
      layerTurnData: true,
      layerBubbles: true,
      layerCautionRings: true,
      layerStackedCrossings: true,
      layerHeightLines: true,
      layerWindTrack: true,
      layerSmmReference: true,
      layerPhoto: true,
      layerEngineReach: true,
      layerWindow: true,
      layerAimLine: true,
    }),
  }),
});

export const LAYER_PRESET_ITEMS = Object.freeze([
  LAYER_PRESETS.cleanOperational,
  LAYER_PRESETS.standardTraining,
  LAYER_PRESETS.fullTelemetry,
]);

/** What the status says for each mode of the clock. */
export const STATUS_TEXT = Object.freeze({ paused: 'Paused', running: 'Running', rewinding: 'Rewinding' });

export const speedLabel = (x) => `${x}×`;

/**
 * The Wind from box in degrees magnetic (the owner's card), like the wind dial (TR-65): it shows and takes
 * °M, 1-360, and the setting it writes stays in true, as the engine reads it. It looks and checks like the ui-kit's
 * number box: a good number goes straight to the setting while typing, a bad one gets the message on Enter or leaving.
 */
function magneticWindBox(settings, cleanups) {
  const id = 'traffic-wind-from-mag';
  const messageId = `${id}-message`;
  const input = h('input', { type: 'number', id, min: 1, max: 360, step: 1, inputmode: 'decimal', 'aria-describedby': messageId });
  const message = h('span', { class: 'control-message', id: messageId });
  const read = () => {
    if (input.validity?.badInput || input.value.trim() === '') return null;
    const n = Number(input.value);
    return Number.isFinite(n) && n >= 1 && n <= 360 ? n : null;
  };
  const setInvalid = (invalid) => {
    if (invalid) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    message.textContent = invalid ? 'Enter a number from 1 to 360°M.' : '';
  };
  input.addEventListener('input', () => {
    const n = read();
    if (n === null) return;
    setInvalid(false);
    settings.update({ windFromDeg: magneticToTrue(n) });
  });
  input.addEventListener('change', () => setInvalid(read() === null));
  const sync = (values) => {
    const mag = trueToMagnetic(values.windFromDeg);
    if (read() !== mag) input.value = String(mag);
  };
  sync(settings.get());
  const stop = settings.subscribe(sync);
  if (typeof stop === 'function') cleanups?.push(stop);
  return h('div', { class: 'control control-number' }, h('label', { for: id }, 'Wind from'), input, h('span', { class: 'control-unit' }, '°M'), message);
}

/**
 * Single-row Variant 1 Workspace & Playback Bar (TR-276 Phase 2):
 *   Left zone:   [ Fly | Edit Pattern | Hot-Spots ] radiogroup
 *   Center zone: Play/Pause, Rewind, −10 s, +10 s, Reset, speed, clock, status
 *   Right zone:  2D | 3D switch, Display ▾, 3D ▾, CH 3 ▾, Settings ▾, Clean (H), version badge
 *   Slim row 2:  Running count tally (hidden in Hot-Spots mode and Clean View)
 *
 * @param {{
 *   controls: any,
 *   settings?: any,
 *   on: Record<string, any>,
 *   available?: { wind?: boolean, view3d?: boolean, photo?: boolean, reach?: boolean, windTrack?: boolean },
 *   listen?: any,
 *   layersInBar?: boolean,
 *   workspaceMode?: 'fly' | 'edit' | 'hotspots',
 * }} options
 */
export function createPlaybackBar({ controls, settings, on, available = {}, layersInBar = false, workspaceMode = 'fly' }) {
  let mode = 'paused';
  let note = null;
  let activeWorkspaceMode = workspaceMode;
  /** @type {Record<string, string>} */
  const disabledWorkspaceModes = {};
  let tallyHiddenByMode = false;
  let hasTallyData = false;
  const cleanups = [];

  const button = (label, onclick, extra = {}) =>
    h('button', { type: 'button', class: 'button ui-btn-compact', onclick, ...extra }, label);

  // ---- Left zone: Variant 1 Workspace Mode Switcher ----
  const workspaceModes = createPillGroup({
    prefix: 'ui',
    label: 'Traffic workspace mode',
    role: 'radiogroup',
    keepFocusableDisabled: true,
    items: [
      { id: 'fly', label: 'Fly', title: 'Live flying workspace' },
      { id: 'edit', label: 'Edit Pattern', title: 'Drag Grob and Harvard patterns on the 2D map' },
      { id: 'hotspots', label: 'Hot-Spots', title: 'Hot-Spot Analysis workspace (lazy-loaded)' },
    ],
    onPick: (id) => on.modeChange?.(id),
    onDisabledPick: (id, reason) => on.modeDisabledPick?.(id, reason),
  });
  workspaceModes.set(activeWorkspaceMode, { disabled: disabledWorkspaceModes });

  // ---- Center zone: Single-row playback transport (standard click handlers, fixes Defect #6) ----
  const playGlyph = h('span', { 'aria-hidden': 'true' }, '▶');
  const playWord = h('span', {}, 'Play');
  const play = h(
    'button',
    {
      type: 'button',
      class: 'button primary ui-btn-compact bar-play',
      onclick: () => (mode === 'paused' ? on.play() : on.pause()),
    },
    playGlyph,
    ' ',
    playWord,
  );
  const rewind = on.rewind
    ? h(
      'button',
      {
        type: 'button',
        class: 'button ui-btn-compact bar-icon-btn',
        'aria-label': 'Rewind',
        'aria-pressed': 'false',
        title: 'Rewind',
        onclick: () => (mode === 'rewinding' ? on.pause() : on.rewind()),
      },
      h('span', { 'aria-hidden': 'true' }, '⏪'),
    )
    : null;
  const back = on.step ? button('−10s', () => on.step(-10), { 'aria-label': 'Back 10 seconds', title: 'Back 10 seconds ([)' }) : null;
  const ahead = on.step ? button('+10s', () => on.step(10), { 'aria-label': 'Ahead 10 seconds', title: 'Ahead 10 seconds (])' }) : null;
  const reset = button('Reset', () => on.reset(), { title: 'Reset run to 0:00 (Home)' });
  const speed = h(
    'select',
    { class: 'bar-speed-select', 'aria-label': 'Playback speed', onchange: () => on.speed(Number(speed.value)) },
    SPEEDS.map((x) => h('option', { value: String(x) }, speedLabel(x))),
  );
  speed.value = String(DEFAULTS.speed);
  const clockTime = h('span', {}, '0:00:00');
  const clock = h('p', { class: 'bar-clock' }, h('span', { class: 'visually-hidden' }, 'Sim time '), clockTime);
  const status = h('p', { class: 'bar-status', role: 'status' }, STATUS_TEXT.paused);

  // Running count under the bar (TR-185, TR-192): follows the clock back on a rewind.
  const tallyHead = h('span', { class: 'bar-tally-head' }, 'Since this run started:');
  const tallyItem = (word) => {
    const n = h('b', {}, '0');
    return { n, el: h('span', { class: 'bar-tally-item' }, `${word} `, n) };
  };
  const tallyParts = {
    conflicts: tallyItem('Conflicts'),
    stackedCrossings: tallyItem('Stacked'),
    breakouts: tallyItem('Breakouts'),
    collisions: tallyItem('Collisions'),
  };
  const tallyRow = h(
    'div',
    { class: 'bar-row bar-tally', role: 'group', 'aria-label': 'Running count', hidden: true },
    tallyHead,
    Object.values(tallyParts).map((p) => p.el),
  );

  // ---- Right zone: View switch + 4 top-bar popover triggers + Clean View + Version ----
  const wind = available.wind
    ? h(
      'div',
      { class: 'bar-wind', role: 'group', 'aria-label': 'Wind' },
      settings?.subscribe ? magneticWindBox(settings, cleanups) : controls.number('windFromDeg', { label: 'Wind from', unit: '°T', min: LIMITS.windFromDeg[0], max: LIMITS.windFromDeg[1], step: 1 }),
      controls.number('windKt', { label: 'Wind speed', unit: 'kt', min: LIMITS.windKt[0], max: LIMITS.windKt[1], step: 1 }),
    )
    : null;
  const viewSwitch = available.view3d ? controls.viewSwitch() : null;
  if (viewSwitch) viewSwitch.classList?.add('ui-choice-pill', 'bar-view-switch');

  const graphicsSwitch = available.view3d
    ? controls.choice('graphicsQuality', { label: 'Graphics', options: [{ value: 'high', label: 'High' }, { value: 'low', label: 'Performance' }] })
    : null;
  if (graphicsSwitch) graphicsSwitch.classList?.add('ui-choice-pill');
  const lookControls = available.view3d ? ct156LookControls() : null;
  const graphicsContent = h(
    'div',
    { class: 'bar-graphics-content' },
    graphicsSwitch,
    lookControls ? h('div', { class: 'bar-look-section' }, h('p', { class: 'traffic-subtitle' }, 'CT-156 look (3D)'), lookControls) : null,
  );

  const displayBtn = h(
    'button',
    { type: 'button', class: 'button ui-btn-compact bar-popover-btn', 'aria-expanded': 'false', title: 'Routes on the map and display layers' },
    'Display \u25be',
  );
  const graphicsBtn = available.view3d
    ? h(
      'button',
      { type: 'button', class: 'button ui-btn-compact bar-popover-btn', 'aria-expanded': 'false', title: '3D Graphics quality, Paint & Look' },
      '3D \u25be',
    )
    : null;
  const commsBadge = h('span', { class: 'bar-badge bar-badge-comms', hidden: true }, '0%');
  const commsBtn = h(
    'button',
    { type: 'button', class: 'button ui-btn-compact bar-popover-btn', 'aria-expanded': 'false', title: 'Tower Frequency CH 3 (310.8) radio log' },
    h('span', {}, 'CH 3 \u25be'),
    commsBadge,
  );
  const settingsBadge = h('span', { class: 'bar-badge bar-badge-mod', hidden: true }, '0');
  const settingsBtn = h(
    'button',
    { type: 'button', class: 'button ui-btn-compact bar-popover-btn', 'aria-expanded': 'false', title: 'Searchable Traffic settings' },
    h('span', {}, 'Settings \u25be'),
    settingsBadge,
  );
  const cleanViewBtn = h(
    'button',
    {
      type: 'button',
      class: 'button ui-btn-compact bar-clean-btn',
      'aria-pressed': 'false',
      title: 'Hide side panels for an unobstructed view (H)',
      onclick: () => on.toggleCleanView?.(),
    },
    'Clean',
  );

  const runwaySelect = h(
    'select',
    {
      class: 'bar-runway',
      'aria-label': 'Active runway',
      onchange: () => {
        const val = runwaySelect.value;
        settings?.update?.({ runway: val });
        on.runwayChange?.(val);
      },
    },
    RUNWAYS.filter((r) => !r.disabled).map((r) => {
      const opt = h(
        'option',
        {
          value: r.id,
          disabled: Boolean(r.disabled),
        },
        r.label,
      );
      if (r.disabled) {
        opt.disabled = true;
        opt.setAttribute?.('disabled', '');
      }
      return opt;
    }),
  );
  runwaySelect.value = settings?.get?.()?.runway ?? DEFAULT_RUNWAY;

  // Layer settings binding & presets (Defect #4 fixed: role="group" + aria-pressed, no bogus menuitemradio).
  const layerControls = layerItems(available).map((item) => {
    const el = controls?.checkbox ? controls.checkbox(item.key, { label: item.label }) : null;
    return { key: item.key, el };
  });

  const layerInputs = new Map();
  for (const { key, el } of layerControls) {
    if (!el) continue;
    const input = (el.querySelector ? el.querySelector('input') : (el.childNodes || []).find((n) => n.tagName === 'INPUT')) ?? el;
    layerInputs.set(key, input);
  }

  let activePresetId = 'standardTraining';

  function detectActivePreset() {
    for (const preset of LAYER_PRESET_ITEMS) {
      let match = true;
      for (const [key, val] of Object.entries(preset.layers)) {
        const input = layerInputs.get(key);
        if (input && 'checked' in input && input.checked !== val) {
          match = false;
          break;
        }
      }
      if (match) return preset.id;
    }
    return null;
  }

  const listedKeys = new Set(layerItems(available).map((item) => item.key));
  function presetFromSettings() {
    const values = settings.get();
    const found = LAYER_PRESET_ITEMS.find((preset) => Object.entries(preset.layers).every(([key, val]) => !listedKeys.has(key) || Boolean(values[key]) === val));
    return found?.id ?? null;
  }
  function getActivePresetId() {
    if (settings?.get) return presetFromSettings();
    return detectActivePreset() ?? activePresetId;
  }

  const presetButtons = LAYER_PRESET_ITEMS.map((preset) => {
    const isDefault = preset.id === getActivePresetId();
    const btn = h(
      'button',
      {
        type: 'button',
        class: `button menu-item layer-preset ${isDefault ? 'active' : ''}`.trim(),
        'aria-pressed': String(isDefault),
        'data-preset': preset.id,
        onclick: () => applyPreset(preset),
      },
      preset.label,
    );
    return { preset, btn };
  });

  function syncPresetButtons() {
    const currentId = getActivePresetId();
    for (const { preset, btn } of presetButtons) {
      const isActive = preset.id === currentId;
      btn.setAttribute('aria-pressed', String(isActive));
      if (btn.classList?.toggle) {
        btn.classList.toggle('active', isActive);
      }
    }
  }

  function applyPreset(preset) {
    activePresetId = preset.id;
    if (settings?.update) {
      settings.update(preset.layers);
    }
    for (const { key } of layerControls) {
      const input = layerInputs.get(key);
      const val = Boolean(preset.layers[key]);
      if (input && input.checked !== val) {
        input.checked = val;
        if (typeof input.dispatch === 'function') input.dispatch('change');
        else if (typeof input.dispatchEvent === 'function') input.dispatchEvent(new Event('change'));
      }
    }
    syncPresetButtons();
    if (on?.preset) on.preset(preset);
  }

  const unsubSettings = settings?.subscribe
    ? settings.subscribe((vals) => {
      syncPresetButtons();
      if (vals?.runway && runwaySelect.value !== vals.runway) {
        runwaySelect.value = vals.runway;
      }
    })
    : null;

  for (const [, input] of layerInputs) {
    input.addEventListener?.('change', () => syncPresetButtons());
  }

  const presetGroup = h(
    'div',
    { class: 'traffic-layer-presets', role: 'group', 'aria-label': 'Layer presets' },
    ...presetButtons.map((p) => p.btn),
  );

  const moreLayers = h(
    'details',
    { class: 'traffic-layer-more' },
    h('summary', {}, 'All layers'),
    h('div', { class: 'traffic-layer-controls' }, ...layerControls.map((c) => c.el).filter(Boolean)),
  );

  const layersBlock = h('div', { class: 'traffic-layers' }, presetGroup, moreLayers);

  const versionBadge = h(
    'span',
    {
      class: 'traffic-version-badge',
      title: `Traffic Pattern Sim ${TRAFFIC_VERSION}`,
      'aria-label': `Traffic Pattern Sim version ${TRAFFIC_VERSION}`,
    },
    TRAFFIC_VERSION,
  );

  const zoneModes = h('div', { class: 'bar-zone bar-zone-modes' }, workspaceModes.element);
  const zoneTransport = h(
    'div',
    { class: 'bar-zone bar-zone-transport' },
    play,
    rewind,
    back,
    ahead,
    reset,
    speed,
    clock,
    status,
  );
  const zoneTools = h(
    'div',
    { class: 'bar-zone bar-zone-tools' },
    wind,
    viewSwitch,
    displayBtn,
    graphicsBtn,
    commsBtn,
    settingsBtn,
    cleanViewBtn,
    versionBadge,
  );

  const element = h(
    'div',
    { class: 'traffic-bar', role: 'region', 'aria-label': 'Workspace, playback and tools' },
    h('div', { class: 'bar-row bar-main' }, zoneModes, zoneTransport, zoneTools),
    tallyRow,
  );

  const write = (node, text) => {
    if (node.textContent !== text) node.textContent = text;
  };

  const syncTallyVisibility = () => {
    tallyRow.hidden = tallyHiddenByMode || !hasTallyData;
  };

  return {
    element,
    /** The Active runway list, for the Setup column. */
    runway: runwaySelect,
    /** The layer presets and ticks, mounted inside the Display popover. */
    layers: layersInBar ? null : layersBlock,
    /** 3D Graphics quality + Look controls, mounted inside the 3D popover. */
    graphicsContent,
    /** Top-bar buttons wired to popovers and Clean View in index.js. */
    triggers: {
      display: displayBtn,
      graphics: graphicsBtn,
      comms: commsBtn,
      settings: settingsBtn,
      cleanView: cleanViewBtn,
    },
    setWorkspaceMode(nextMode) {
      activeWorkspaceMode = nextMode;
      workspaceModes.set(activeWorkspaceMode, { disabled: disabledWorkspaceModes });
    },
    setWorkspaceModeDisabled(id, disabled, reason = '') {
      if (disabled) disabledWorkspaceModes[id] = reason;
      else delete disabledWorkspaceModes[id];
      workspaceModes.set(activeWorkspaceMode, { disabled: disabledWorkspaceModes });
    },
    setCommsBusy(pct) {
      if (pct == null || !Number.isFinite(pct)) {
        commsBadge.hidden = true;
        commsBtn.classList.remove('has-badge');
        return;
      }
      const text = `${Math.round(pct)}%`;
      write(commsBadge, text);
      commsBadge.hidden = false;
      commsBtn.classList.add('has-badge');
    },
    setSettingsModifiedCount(count) {
      const n = Math.max(0, Math.round(Number(count) || 0));
      write(settingsBadge, String(n));
      settingsBadge.hidden = n === 0;
      settingsBtn.classList.toggle('has-badge', n > 0);
    },
    setCleanView(active) {
      const on = Boolean(active);
      cleanViewBtn.setAttribute('aria-pressed', String(on));
      cleanViewBtn.classList.toggle('is-active', on);
      write(cleanViewBtn, on ? 'Panels' : 'Clean');
      cleanViewBtn.title = on ? 'Restore side panels (H)' : 'Hide side panels for an unobstructed view (H)';
    },
    setTallyHidden(hidden) {
      tallyHiddenByMode = Boolean(hidden);
      syncTallyVisibility();
    },
    applyPreset,
    setPreset(presetId) {
      const preset = typeof presetId === 'string' ? LAYER_PRESETS[presetId] : presetId;
      if (preset) applyPreset(preset);
    },
    setState({ mode: nextMode, clockText, speed: nextSpeed, note: nextNote, tally } = /** @type {{ mode?: string, clockText?: string, speed?: number, note?: string | null, tally?: any }} */ ({})) {
      if (nextNote !== undefined) note = nextNote || null;
      if (nextMode !== undefined && STATUS_TEXT[nextMode]) {
        mode = nextMode;
        write(playGlyph, mode === 'paused' ? '▶' : '❚❚');
        write(playWord, mode === 'paused' ? 'Play' : 'Pause');
        rewind?.setAttribute('aria-pressed', String(mode === 'rewinding'));
      }
      write(status, note ?? STATUS_TEXT[mode]);
      if (clockText !== undefined) write(clockTime, clockText);
      if (nextSpeed !== undefined && speed.value !== String(nextSpeed)) speed.value = String(nextSpeed);
      if (tally) {
        hasTallyData = true;
        syncTallyVisibility();
        write(tallyHead, tally.proceduresOnly ? 'Since this run started (Procedures only):' : 'Since this run started:');
        for (const [key, part] of Object.entries(tallyParts)) write(part.n, String(tally[key] ?? 0));
        tallyParts.conflicts.el.classList.toggle('is-red', (tally.conflicts ?? 0) > 0);
      }
    },
    dispose() {
      unsubSettings?.();
      for (const stop of cleanups.splice(0)) stop();
    },
  };
}
