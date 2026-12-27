// The Debug card (the owner's ruling & 11 Nov 2026, TS-252): interactive 5×5 cone-spot and 50 ft altitude launcher plus
// the saved 1–9 benchmark cases from live/debug-scenarios.js. A launch starts the 2-ship again with the scenario's options,
// places #2 in 65%-TQ cruise trim, flies 2 s in position, and then fires the manoeuvre event automatically.
import { h } from '../../ui-kit/dom.js';
import {
  DEBUG_SCENARIOS,
  FW_DEBUG_CONE_SPOTS,
  FW_DEBUG_HEIGHT_PRESETS,
  FW_DEBUG_ALTITUDE_STEPS_FT,
  FW_DEBUG_MANOEUVRES,
  IN_POSITION_SEC,
  fwDebugWedgeHeightFt,
  buildCustomDebugScenario,
} from './live/debug-scenarios.js';

const KEPT_OPTIONS = ['fluidBank', 'fwWing']; // the options a scenario sets that a normal Reset must not keep

const signedFt = (ft) => (ft === 0 ? '0 ft' : `${ft > 0 ? '+' : '−'}${Math.abs(ft)} ft`);
const altOptionLabel = (ft) => (ft === 0 ? '0 ft (Co-alt)' : `${signedFt(ft)} (${ft > 0 ? 'high' : 'low'})`);

/**
 * start(scenario): the screen restarts the formation with scenario.options, runs scenario.setup and starts playing; it
 * returns the formation's state. formation: the screen's formation (its state.tSec is the clock).
 */
export function createDebugCard({ formation, start }) {
  const line = h('p', { class: 'ts-debug-line', role: 'status' }, 'Pick a cone spot and height, then launch a manoeuvre.');
  let run = null; // { sc, t0, next }
  let before = null; // the options as they were before the first scenario, put back by restoreOptions()

  let spotKey = '750-45';
  let activePresetKey = 'co-alt';
  let heightFt = 0;
  let activeLaunchBtn = null;

  const currentSpot = () => FW_DEBUG_CONE_SPOTS.find((s) => s.key === spotKey) ?? FW_DEBUG_CONE_SPOTS[2];

  const spotButtons = FW_DEBUG_CONE_SPOTS.map((spot) =>
    h('button', {
      type: 'button',
      class: 'button ts-debug-pill',
      'data-spot': spot.key,
      onclick: () => selectSpot(spot.key),
    }, spot.label),
  );

  const heightButtons = FW_DEBUG_HEIGHT_PRESETS.map((preset) =>
    h('button', {
      type: 'button',
      class: 'button ts-debug-pill',
      'data-height-preset': preset.key,
      onclick: () => selectHeightPreset(preset.key),
    }, preset.label),
  );

  const altSelect = h(
    'select',
    {
      class: 'ts-select ts-debug-alt-select',
      'aria-label': 'Relative altitude vs Lead (50 ft steps)',
      onchange: () => {
        heightFt = Number(altSelect.value) || 0;
        const match = FW_DEBUG_HEIGHT_PRESETS.find((p) => fwDebugWedgeHeightFt(currentSpot().rangeFt, p.share) === heightFt);
        activePresetKey = match ? match.key : null;
        syncPickerUi();
      },
    },
    ...FW_DEBUG_ALTITUDE_STEPS_FT.map((ft) => h('option', { value: String(ft) }, altOptionLabel(ft))),
  );

  const launchButtons = FW_DEBUG_MANOEUVRES.map((man) => {
    const btn = h('button', {
      type: 'button',
      class: 'button ts-debug-launch',
      'data-manoeuvre': man.key,
      onclick: () => press(buildCustomDebugScenario({ spotKey, heightFt, manoeuvreKey: man.key }), btn),
    }, man.label);
    return btn;
  });

  const savedButtons = DEBUG_SCENARIOS.map((sc, i) => {
    const btn = h('button', {
      type: 'button',
      class: 'button ts-debug-button',
      onclick: () => press(sc, btn),
    }, `${i + 1}. ${sc.label}`);
    return btn;
  });

  function syncPickerUi() {
    const spot = currentSpot();
    for (const b of spotButtons) {
      b.setAttribute('aria-pressed', String(b.dataset.spot === spot.key));
    }
    for (let i = 0; i < FW_DEBUG_HEIGHT_PRESETS.length; i++) {
      const preset = FW_DEBUG_HEIGHT_PRESETS[i];
      const wFt = fwDebugWedgeHeightFt(spot.rangeFt, preset.share);
      const btn = heightButtons[i];
      btn.textContent = `${preset.label} (${preset.share === 0 ? '0' : `${wFt > 0 ? '+' : '−'}${Math.abs(wFt)}`})`;
      btn.setAttribute('aria-pressed', String(activePresetKey === preset.key));
    }
    altSelect.value = String(heightFt);
  }

  function selectSpot(nextSpotKey) {
    spotKey = nextSpotKey;
    const spot = currentSpot();
    if (activePresetKey != null) {
      const preset = FW_DEBUG_HEIGHT_PRESETS.find((p) => p.key === activePresetKey);
      if (preset) heightFt = fwDebugWedgeHeightFt(spot.rangeFt, preset.share);
    } else {
      const match = FW_DEBUG_HEIGHT_PRESETS.find((p) => fwDebugWedgeHeightFt(spot.rangeFt, p.share) === heightFt);
      activePresetKey = match ? match.key : null;
    }
    syncPickerUi();
  }

  function selectHeightPreset(presetKey) {
    const preset = FW_DEBUG_HEIGHT_PRESETS.find((p) => p.key === presetKey);
    if (!preset) return;
    activePresetKey = preset.key;
    heightFt = fwDebugWedgeHeightFt(currentSpot().rangeFt, preset.share);
    syncPickerUi();
  }

  function setPressedLaunch(targetBtn) {
    activeLaunchBtn = targetBtn;
    for (const b of [...launchButtons, ...savedButtons]) {
      if (b === targetBtn) b.setAttribute('aria-pressed', 'true');
      else b.removeAttribute('aria-pressed');
    }
  }

  syncPickerUi();

  const element = h('details', { class: 'ts-debug' },
    h('summary', {}, 'Debug card'),
    h('p', { class: 'ts-hint' }, 'Pick a cone spot and height, then launch: #2 starts trimmed at 65% TQ, holds 2 s, then the event fires.'),
    line,
    h('div', { class: 'ts-debug-section' },
      h('span', { class: 'ts-debug-label' }, '1. Cone spot'),
      h('div', { class: 'ts-debug-pills' }, ...spotButtons),
    ),
    h('div', { class: 'ts-debug-section' },
      h('span', { class: 'ts-debug-label' }, '2. Height in cone (±0.4 × slant)'),
      h('div', { class: 'ts-debug-pills' }, ...heightButtons),
      h('label', { class: 'ts-debug-alt-row' },
        h('span', { class: 'ts-debug-sublabel' }, 'Altitude (50 ft steps)'),
        altSelect,
      ),
    ),
    h('div', { class: 'ts-debug-section' },
      h('span', { class: 'ts-debug-label' }, '3. Launch manoeuvre'),
      h('div', { class: 'ts-debug-launches' }, ...launchButtons),
    ),
    h('details', { class: 'ts-debug-saved' },
      h('summary', {}, 'Saved 1–9 benchmark cases'),
      h('div', { class: 'ts-debug-buttons' }, ...savedButtons),
    ),
  );

  function press(sc, sourceBtn = null) {
    const o = formation.options();
    const kept = before ?? Object.fromEntries(KEPT_OPTIONS.map((k) => [k, o[k]]));
    run = null;
    start(sc);
    before = kept; // start() may have run a normal Reset first (a 4-ship put back to 2), which clears it
    setPressedLaunch(sourceBtn);
    if (!sc.events || sc.events.length === 0) {
      line.textContent = `${sc.position} — steady in position`;
      return;
    }
    run = { sc, t0: formation.state.tSec, next: 0 };
    line.textContent = `${sc.position} (${IN_POSITION_SEC} s)`;
  }

  return {
    element,
    /** Called after each frame's steps while playing. */
    tick() {
      if (!run) return;
      const { sc } = run;
      const t = formation.state.tSec - run.t0;
      const ev = sc.events[run.next];
      if (!ev) {
        if (sc.events.length === 0 || t > sc.events[sc.events.length - 1].atSec + 5) run = null; // finished; the line keeps the last words
        return;
      }
      if (run.next === 0) line.textContent = `${sc.position} (${Math.max(0, ev.atSec - t).toFixed(0)} s)`;
      if (t + 1e-9 < ev.atSec) return;
      const how = ev.run(formation);
      line.textContent = how === 'refused' ? `${ev.text} (refused: the formation would not take it)` : ev.text;
      run.next++;
    },
    /** Another run (Reset, a Setup change) ends any scenario still waiting for its event. */
    cancel() {
      run = null;
      if (activeLaunchBtn) setPressedLaunch(null);
    },
    /** Current saved user options (if a debug scenario overrode them), without clearing them. */
    baseOptions() {
      return before ? { ...before } : {};
    },
    /** The options the first scenario replaced, to hand back to the next normal Reset (once). */
    restoreOptions() {
      const o = before ?? {};
      before = null;
      return o;
    },
  };
}

