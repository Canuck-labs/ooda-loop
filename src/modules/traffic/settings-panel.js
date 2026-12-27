// The Traffic Sim's settings: every tuning number behind one searchable menu (TR-276 Phase 2).
// It fills the shared ui-kit v2 settings menu with live search, category filter chips,
// a Modified (N) counter, inline 1-line hints, and Reset to Standard Defaults (D384).
import { h } from '../../ui-kit/dom.js';
import { createSettingsMenu } from '../../ui-kit/settings-menu.js';
import { PAINT_OPTIONS } from '../../ui-kit/ct156-model.js';
import { DEFAULTS, LIMITS } from './defaults.js';
import { numbersAreEstimates } from './types.js';

export const TITLE = 'Traffic settings';

// Every setting this menu edits.
export const PANEL_KEYS = Object.freeze([
  'conflictLatFt',
  'conflictVertFt',
  'cautionLatFt',
  'cautionVertFt',
  'stackedLatFt',
  'stackedVertFt',
  'grobStraightInSpacingFt',
  'autoDeconflict',
  'plannedStackNoMove',
  'grobInitialMoveOver',
  'siCatchUpLowApproach',
  'grobLaterBreakFromRollout',
  'harvardLaterBreak',
  'straightInTurnsForWind',
  'proceduresOnly', // its switch is in the Grob pattern box (grob-editor.js); Reset puts it back off too
  'pflHold120',
  'pflFirstStageFt',
  'pflEjectAtLowKey',
  'pflKeysIntoWind',
  'busyGrobs',
  'closedPatternBankDeg',
  'aircraftScale',
  'pilotProfile',
  'flyingDeviations',
  'oodaPerception',
  'annexJRadio',
  'vhfClearanceQueue',
  'showSpeechBubbles',
  'photoOpacityPct',
  'paint',
  'graphicsQuality',
]);

const defaultsFor = (keys) => Object.fromEntries(keys.map((key) => [key, DEFAULTS[key]]));

/**
 * controls, settings: the ui-kit controls bound to the traffic settings, and those settings.
 * onToggle(collapsed): the menu was opened or closed by the person.
 * onModifiedChange(count): called whenever the number of non-default settings changes.
 * available: { photo, view3d }.
 * photoHome: optional, retained for compatibility.
 * Returns { element, collapsed, setCollapsed(bool), refreshModified(), getModifiedCount(), focusSearch(), dispose() }.
 * @param {{
 *   controls?: any,
 *   settings?: any,
 *   onToggle?: (collapsed: boolean) => void,
 *   onModifiedChange?: (count: number) => void,
 *   available?: { photo?: boolean, view3d?: boolean },
 *   photoHome?: Record<string, any>,
 *   collapsed?: boolean,
 * }} [options]
 */
export function createSettingsPanel({
  controls,
  settings,
  onToggle,
  onModifiedChange,
  available = {},
  collapsed = false,
} = {}) {
  const countModified = () => {
    const vals = settings?.get?.() ?? DEFAULTS;
    let n = 0;
    for (const k of PANEL_KEYS) {
      if (vals[k] !== DEFAULTS[k]) n += 1;
    }
    return n;
  };

  const menu = createSettingsMenu({
    title: TITLE,
    collapsed,
    resetLabel: 'Reset to Standard Defaults',
    onToggle,
    onReset: () => settings.update(defaultsFor(PANEL_KEYS)),
    searchable: {
      placeholder: 'Filter settings (PFL, spacing, CH 3, OODA)…',
      label: 'Filter Traffic settings',
    },
    chips: true,
    countModified,
  });

  const findResetButton = (node) => {
    if (node?.getAttribute?.('class') === 'settings-reset') return node;
    for (const child of node?.childNodes ?? []) {
      const found = findResetButton(child);
      if (found) return found;
    }
    return null;
  };
  const resetBtn = findResetButton(menu.element);
  if (resetBtn) resetBtn.setAttribute('title', 'Reset to Standard Defaults');

  const itemHandles = new Map();
  const addRow = (key, control, hint, keywords = '') => {
    const isMod = settings?.get ? settings.get()[key] !== DEFAULTS[key] : false;
    const handle = menu.item(control, { hint, keywords: `${key} ${keywords}`.trim(), modified: isMod });
    itemHandles.set(key, handle);
    return handle.element;
  };

  const feet = (key, label, step = 50) => controls.number(key, { label, unit: 'ft', min: LIMITS[key][0], max: LIMITS[key][1], step });

  const limits = menu.section('Conflict limits', { category: 'conflict' });
  limits.append(
    addRow('conflictLatFt', feet('conflictLatFt', 'Conflict: lateral'), 'Inside this and the vertical limit is a conflict.', 'spacing separation'),
    addRow('conflictVertFt', feet('conflictVertFt', 'Conflict: vertical'), 'Inside this and the lateral limit is a conflict.', 'spacing separation'),
    addRow('cautionLatFt', feet('cautionLatFt', 'Caution: lateral'), 'Inside this and the vertical limit is a caution.', 'spacing separation'),
    addRow('cautionVertFt', feet('cautionVertFt', 'Caution: vertical'), 'Inside this and the lateral limit is a caution.', 'spacing separation'),
    addRow('stackedLatFt', feet('stackedLatFt', 'Stacked crossing: lateral (est.)'), 'Inside this and the vertical limit, outside caution: a stacked crossing.', 'spacing'),
    addRow('stackedVertFt', feet('stackedVertFt', 'Stacked crossing: vertical (est.)'), 'Inside this and the lateral limit, outside caution: a stacked crossing.', 'spacing'),
    addRow('grobStraightInSpacingFt', feet('grobStraightInSpacingFt', 'Grob straight-in: spacing behind a CT-156 straight-in (est.)'), 'A Grob gets straight-in only if it stays this far from every CT-156 straight-in on shared base/final.', 'spacing si'),
    addRow('autoDeconflict', controls.checkbox('autoDeconflict', { label: 'Automatic deconfliction' }), 'Aircraft give way by the Flying Orders and the SMM, and break out if still too close.', 'tower'),
    addRow('plannedStackNoMove', controls.checkbox('plannedStackNoMove', { label: 'Planned height stack: neither gives way (est.)' }), 'Level aircraft on different procedural heights (within 50 ft) skip caution give-way; red still acts.', 'stacking'),
    addRow('grobInitialMoveOver', controls.checkbox('grobInitialMoveOver', { label: 'Grob on initial: move over, then break (est.)' }), 'Grob on initial moves ~500 ft right between runways when giving way to a CT-156 on final.', 'initial'),
    addRow('siCatchUpLowApproach', controls.checkbox('siCatchUpLowApproach', { label: 'CT-156 catching a Grob on a straight-in final: move over, low approach (est.)' }), 'CT-156 moves ~500 ft right for a 2,100 ft / 120 KIAS low approach and go-around.', 'straight-in'),
    addRow('grobLaterBreakFromRollout', controls.checkbox('grobLaterBreakFromRollout', { label: 'Grob break-later: count leader from roll-out to perch (est.)' }), 'Counts a leading Grob anywhere between break roll-out and perch, even in crosswinds.', 'spacing break'),
    addRow('harvardLaterBreak', controls.checkbox('harvardLaterBreak', { label: 'Harvard break-later for spacing (est.)' }), 'CT-156 flies further on initial up to departure end for 2,000 ft downwind spacing.', 'spacing break'),
  );

  // TR-201: grouped under Conflict limits chip so spacing & rules sit together.
  menu.section('Straight-in', { category: 'conflict' }).append(
    addRow('straightInTurnsForWind', controls.checkbox('straightInTurnsForWind', { label: 'Straight-in turns planned for the wind (est.)' }), 'Starts base, Gate and final turns at set bank so track rolls out on the next line in wind.', 'si wind'),
  );

  // PFL settings: TR-214 and TR-215 ratified by the owner's ruling; EFIG p.406 / SMM 13.12.
  menu.section('PFL', { category: 'pfl' }).append(
    addRow('pflHold120', controls.checkbox('pflHold120', { label: 'PFL: hold 120 KIAS to first-stage flare' }), 'Holds 120 KIAS gear down to first-stage flare, then checks to 3° and bleeds speed.', 'emergency glide'),
    addRow('pflFirstStageFt', feet('pflFirstStageFt', 'PFL: first-stage flare height (est.)', 10), 'Height above runway where first-stage flare begins when holding 120 KIAS.', 'emergency glide'),
    addRow('pflEjectAtLowKey', controls.checkbox('pflEjectAtLowKey', { label: 'PFL: eject at Low Key height if short' }), 'At 3,700 ft MSL, a glide that cannot reach the threshold at 120 KIAS ejects there.', 'emergency'),
    addRow('pflKeysIntoWind', controls.checkbox('pflKeysIntoWind', { label: 'PFL: shift keys into wind (>= 15 kt)' }), 'Shifts High Key upwind ~1,000 ft per 10 kt from 15 kt (EFIG p.406, SMM 13.12).', 'emergency wind'),
  );

  // Circuit settings (Busy circuit wave size + Closed pattern bank angle).
  menu.section('Circuit', { category: 'circuit' }).append(
    addRow('busyGrobs', controls.number('busyGrobs', { label: 'Busy circuit: Grobs', min: LIMITS.busyGrobs[0], max: LIMITS.busyGrobs[1], step: 1 }), 'Grobs added to Busy circuit 70 s apart (0 for CT-156s only). Restarts run from 0:00.', 'traffic'),
    addRow('closedPatternBankDeg', controls.select('closedPatternBankDeg', {
      label: 'Closed pattern bank angle',
      options: [
        { value: 45, label: '45°' },
        { value: 50, label: '50° (Standard)' },
        { value: 60, label: '60°' },
      ],
    }), 'Target bank angle for closed pattern climbing turn.', 'closed'),
  );

  menu.section('Pilot & radio', { category: 'radio' }).append(
    addRow('pilotProfile', controls.select('pilotProfile', {
      label: 'Pilot skill profile',
      options: [
        { value: 'ideal', label: 'Ideal [OFF]' },
        { value: 'phase2_solo', label: 'Phase 2 Solo (P2)' },
        { value: 'phase3_solo', label: 'Phase 3 Solo (P3)' },
        { value: 'new_ip', label: 'New IP (IP-N)' },
        { value: 'exp_ip', label: 'Experienced IP (IP-E)' },
        { value: 'mixed_wing', label: 'Mixed Wing (25/25/25/25)' },
      ],
    }), 'Select a 15 Wing Moose Jaw skill preset, Mixed Wing, or Ideal [OFF] (bit-exact V2.601).', 'ooda'),
    addRow('flyingDeviations', controls.checkbox('flyingDeviations', { label: 'Flying deviations (est.)' }), 'Spring-damper altitude, lateral track, airspeed, break/perch timing and Window glide wander.', 'ooda'),
    addRow('oodaPerception', controls.checkbox('oodaPerception', { label: 'OODA perception & VHF radio (est.)' }), 'Visual scan acquisition, track coast, startle latency, and CYMJ pilot/Tower calls.', 'ch3 ch 3 vhf'),
    addRow('annexJRadio', controls.checkbox('annexJRadio', { label: 'CYMJ CH 3 (310.8) Annex J radio' }), 'Verbatim WFO AL 6.2 Annex J 3-part radio calls, Catch A closed gate, and 90° final intent lock.', 'ch3 ch 3 vhf'),
    addRow('vhfClearanceQueue', controls.checkbox('vhfClearanceQueue', { label: 'Active CH 3 saturation queue (WFO, est.)' }), 'Priority CH 3 contention/garble and WFO consequences (unseq F/T, uncleared G/A, PFL delay).', 'ch3 ch 3 vhf'),
    addRow('showSpeechBubbles', controls.checkbox('showSpeechBubbles', { label: 'Radio speech bubbles' }), 'Shows speech-scaled CH 3 callouts over transmitting aircraft and Control Tower in 2D and 3D.', 'ch3 ch 3 vhf'),
    h('p', { class: 'settings-note' }, 'Pilot skill & radio parameters are estimates.'),
  );

  const displaySec = menu.section('Display & 3D', { category: 'display' });
  displaySec.append(
    addRow('aircraftScale', controls.slider('aircraftScale', {
      label: 'Aircraft size',
      min: LIMITS.aircraftScale[0],
      max: LIMITS.aircraftScale[1],
      step: 0.5,
      format: (v) => (Number(v) === 1 ? 'Realistic' : `${v}×`),
    }), 'Realistic is true size. Slide right to draw aircraft bigger.', 'scale'),
  );
  if (available.photo) {
    displaySec.append(
      addRow('photoOpacityPct', controls.number('photoOpacityPct', { label: 'Photo opacity', unit: '%', min: LIMITS.photoOpacityPct[0], max: LIMITS.photoOpacityPct[1], step: 5 }), 'Satellite photo opacity on the 2D map.', 'satellite map'),
    );
  }
  if (available.view3d) {
    displaySec.append(
      addRow('paint', controls.select('paint', { label: 'Paint (3D)', options: PAINT_OPTIONS }), 'Shows zoomed right in; from further off, a plain T-6.', 'livery 3d'),
    );
  }
  if (numbersAreEstimates('CT-102B')) {
    displaySec.append(h('p', { class: 'settings-note' }, 'CT-102B numbers are estimates.'));
  }
  if (numbersAreEstimates('CT-157')) {
    displaySec.append(h('p', { class: 'settings-note' }, 'CT-157: unchecked public PC-21 figures and estimates, not yet accepted by a pilot. It flies the Harvard’s pattern and speeds, so it is nearer its stall: 92 KIAS clean, against the Harvard’s 84.'));
  }

  const syncModified = () => {
    const vals = settings?.get?.() ?? DEFAULTS;
    for (const [key, handle] of itemHandles) {
      handle.setModified(vals[key] !== DEFAULTS[key]);
    }
    menu.refreshFilter();
    onModifiedChange?.(countModified());
  };

  const unsub = settings?.subscribe ? settings.subscribe(() => syncModified()) : null;
  syncModified();

  return {
    element: menu.element,
    get collapsed() {
      return menu.collapsed;
    },
    setCollapsed: menu.setCollapsed,
    refreshModified: syncModified,
    getModifiedCount: countModified,
    focusSearch: () => /** @type {HTMLElement | null} */ (menu.element.querySelector('.settings-filter-input'))?.focus?.({ preventScroll: true }),
    dispose: () => {
      unsub?.();
    },
  };
}
