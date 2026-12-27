// The 3D view's own control bar (tasks/traffic-camera/plan.md, Phase 3):
// 2-Tier Segmented Pill Toolbar matching Turn Fight and platform standards:
// Tier 1: Mount (Overview, Tower, Free Drone, Chase, Cockpit)
// Tier 2: Aim Modes & Presets (Field/Fit/High/Top for Overview; Freelook/Track/Rwy 29L for Tower & Free;
//         Trail/Orbit/Rwy 29L for Chase; Boresight/Freelook/Rwy 29L + Seat for Cockpit)
// Follow selector, Graphics quality switch, hotkey hints, and live status notes.
import { ESRI_IMAGERY } from '../../ui-kit/map-tiles.js';
import { TERRAIN_CREDIT } from '../../core/terrain-tiles.js';
import { OSM_CREDIT } from './osm-features.js';
import { h, clear } from '../../ui-kit/dom.js';
import { createPillGroup } from '../../ui-kit/camera-bar.js';
import {
  CAMERA_MOUNTS, OVERVIEW_PRESETS, AIM_MODES, COCKPIT_SEATS,
  DEFAULT_CAMERA_STATE, stateFromLegacy,
} from './camera-views.js';

export const QUALITY_CHOICES = Object.freeze([
  { value: 'high', label: 'High' },
  { value: 'low', label: 'Performance' },
]);

let nextId = 0;

/** Converts 2-tier state to legacy view id */
export function legacyViewFromState(state) {
  if (state.mount === 'overview') return state.preset || 'field';
  if (state.mount === 'tower') return 'tower';
  if (state.mount === 'free') return 'free';
  if (state.mount === 'chase') return state.aim === 'padlock' ? 'padlock' : 'low';
  if (state.mount === 'cockpit') return (state.aim === 'padlock' || state.aim === 'padlock_lead') ? 'padlock' : 'cockpit';
  return 'field';
}

/**
 * @param {{
 *   onCamera?: (cam: { mount: string, preset: string, aim: string, seat: string }) => void,
 *   onView?: (id: string) => void,
 *   onFollow?: (id: string | null) => void,
 *   onQuality?: (q: string) => void,
 *   initialCamera?: { mount: string, preset: string, aim: string, seat: string },
 *   initialQuality?: string,
 * }} options
 */
export function createCameraBar({
  onCamera = () => {},
  onView = () => {},
  onFollow = () => {},
  onQuality = () => {},
  initialCamera = DEFAULT_CAMERA_STATE,
  initialQuality = 'low',
}) {
  const n = ++nextId;
  const followId = `traffic-3d-follow-${n}`;

  let camState = { ...DEFAULT_CAMERA_STATE, ...initialCamera };
  let currentQuality = initialQuality;
  let currentHasPartner = false;

  const listeners = [];
  const listen = (el, type, fn) => {
    el.addEventListener(type, fn);
    listeners.push(() => el.removeEventListener(type, fn));
  };

  // ---- Tier 1: Mount Pills (ARIA radiogroup via ui-kit/camera-bar.js) ----
  const mountGroup = createPillGroup({
    prefix: 'traffic-cam',
    label: 'Camera Mount',
    role: 'radiogroup',
    items: CAMERA_MOUNTS.map((m) => ({ id: m.id, label: m.label })),
    onPick: (id) => selectMount(id),
  });

  // ---- Tier 2: Pre-built Aim / Preset / Seat Sub-groups (zero DOM rebuilds or listener leaks in syncUi) ----
  const buildAimGroup = (items, onPick) => {
    const grp = createPillGroup({
      prefix: 'traffic-cam',
      label: 'Camera Mode',
      role: 'radiogroup',
      items: items.map((item) => ({ id: item.id, label: item.label })),
      onPick,
    });
    grp.element.classList.add('traffic-cam-subgroup');
    grp.element.hidden = true;
    return grp;
  };

  const subGroups = {
    overview: buildAimGroup(OVERVIEW_PRESETS, (id) => selectPreset(id)),
    tower: buildAimGroup(AIM_MODES.tower ?? AIM_MODES.free, (id) => selectAim(id)),
    free: buildAimGroup(AIM_MODES.free, (id) => selectAim(id)),
    chase: buildAimGroup(AIM_MODES.chase ?? AIM_MODES.free, (id) => selectAim(id)),
    cockpitSolo: buildAimGroup((AIM_MODES.cockpit ?? AIM_MODES.free).filter((a) => a.id !== 'padlock_lead'), (id) => selectAim(id)),
    cockpitWing: buildAimGroup(AIM_MODES.cockpit ?? AIM_MODES.free, (id) => selectAim(id)),
  };

  const subGroupHost = h(
    'div',
    { class: 'traffic-cam-subgroup-host' },
    subGroups.overview.element,
    subGroups.tower.element,
    subGroups.free.element,
    subGroups.chase.element,
    subGroups.cockpitSolo.element,
    subGroups.cockpitWing.element,
  );

  const seatGroup = createPillGroup({
    prefix: 'traffic-cam',
    label: 'Cockpit Seat',
    role: 'radiogroup',
    items: COCKPIT_SEATS.map((s) => ({ id: s.id, label: s.label })),
    onPick: (id) => selectSeat(id),
  });
  seatGroup.element.classList.add('traffic-cam-seatgroup');
  seatGroup.element.hidden = true;

  // ---- Follow Aircraft Selector ----
  const followSelect = h('select', { id: followId }, h('option', { value: '' }, 'None'));
  const followContainer = h('div', { class: 'traffic-cam-follow' },
    h('label', { for: followId }, 'Follow'),
    followSelect
  );

  function syncQuality(quality) {
    currentQuality = quality;
  }

  // ---- Hint & Shortcuts Line ----
  const hintLine = h('div', { class: 'traffic-cam-hint', 'aria-live': 'polite' });
  // The photo's, the ground heights' and the roads' credits (OpenStreetMap's licence asks for its own wherever they show, TR-147).
  // They sit in the bar because the side panels cover the map's corners.
  const credit = h('p', { class: 'traffic-cam-credit' }, [ESRI_IMAGERY.credit, TERRAIN_CREDIT, OSM_CREDIT].join(' · '));
  const note = h('span', { class: 'traffic-3d-note', role: 'status', 'aria-live': 'polite' });

  // Main container
  const rowTop = h('div', { class: 'traffic-cam-row' },
    mountGroup.element,
    subGroupHost,
    seatGroup.element,
    followContainer,
  );

  const element = h('div', { class: 'traffic-3d-bar', role: 'group', 'aria-label': '3D camera' },
    rowTop,
    hintLine,
    note,
    credit
  );

  // Stop pointer events inside bar from dragging canvas
  listen(element, 'pointerdown', (e) => e.stopPropagation?.());
  listen(followSelect, 'change', () => onFollow(followSelect.value || null));

  function selectMount(mountId) {
    const next = { ...camState, mount: mountId };
    if (mountId === 'overview') {
      next.preset = camState.preset || 'field';
      next.aim = 'boresight';
    } else if (mountId === 'tower') {
      next.aim = camState.aim === 'padlock' ? 'padlock' : (followSelect.value ? 'track' : 'freelook');
    } else if (mountId === 'free') {
      next.aim = camState.aim === 'padlock' ? 'padlock' : 'freelook';
    } else if (mountId === 'chase') {
      next.aim = camState.aim === 'padlock' ? 'padlock' : 'boresight';
    } else if (mountId === 'cockpit') {
      next.aim = (camState.aim === 'padlock' || (camState.aim === 'padlock_lead' && currentHasPartner)) ? camState.aim : 'boresight';
      next.seat = camState.seat || 'front';
    }
    camState = next;
    syncUi();
    onCamera(camState);
  }

  function selectPreset(presetId) {
    camState = { ...camState, preset: presetId };
    syncUi();
    onCamera(camState);
  }

  function selectAim(aimId) {
    camState = { ...camState, aim: aimId };
    syncUi();
    onCamera(camState);
  }

  function selectSeat(seatId) {
    camState = { ...camState, seat: seatId };
    syncUi();
    onCamera(camState);
  }

  function syncUi() {
    // 1. Mount pills
    mountGroup.set(camState.mount);

    // 2. Sub-group pills (show only the active mount's pre-built radiogroup; zero DOM rebuilds or listener leaks)
    const activeSubKey = camState.mount === 'cockpit'
      ? (currentHasPartner ? 'cockpitWing' : 'cockpitSolo')
      : (subGroups[camState.mount] ? camState.mount : 'free');
    for (const [key, grp] of Object.entries(subGroups)) {
      const show = key === activeSubKey;
      grp.element.hidden = !show;
      if (show) {
        grp.set(camState.mount === 'overview' ? camState.preset : camState.aim);
      }
    }

    // 3. Cockpit seat group
    seatGroup.element.hidden = camState.mount !== 'cockpit';
    if (!seatGroup.element.hidden) {
      seatGroup.set(camState.seat);
    }

    // 4. Follow container visibility
    followContainer.hidden = camState.mount === 'overview';

    // 5. Update hint line
    updateHint();
  }

  function updateHint() {
    clear(hintLine);
    const kbd = (key) => h('kbd', { class: 'traffic-kbd' }, key);
    if (camState.mount === 'free') {
      hintLine.append(
        kbd('WASD'), ' Fly \u00a0',
        kbd('R'), '/', kbd('F'), ' Alt \u00a0',
        kbd('Shift'), ' 4× \u00a0·\u00a0 ',
        kbd('C'), ' Track \u00a0',
        kbd('P'), ' Rwy 29L \u00a0',
        kbd('['), '/', kbd(']'), ' Target'
      );
    } else if (camState.mount === 'tower') {
      hintLine.append(
        kbd('C'), ' Track \u00a0',
        kbd('P'), ' Rwy 29L \u00a0',
        kbd('['), '/', kbd(']'), ' Target \u00a0·\u00a0 Drag looks out cab windows'
      );
    } else if (camState.mount === 'cockpit') {
      hintLine.append(
        kbd('C'), ' Center \u00a0',
        kbd('P'), ' Rwy 29L \u00a0',
        kbd('Shift'), ' Zoom \u00a0', // held (the owner's ruling)
        kbd('['), '/', kbd(']'), ' Target \u00a0·\u00a0 Drag turns head'
      );
    } else if (camState.mount === 'chase') {
      hintLine.append(
        kbd('C'), ' Center \u00a0',
        kbd('P'), ' Rwy 29L \u00a0',
        kbd('['), '/', kbd(']'), ' Target \u00a0·\u00a0 Drag orbits'
      );
    } else {
      hintLine.append('Drag orbits · Scroll zooms · Shift-drag pans');
    }
  }

  // Initial sync
  syncUi();
  syncQuality(initialQuality);

  let lastIds = '';
  return {
    element,
    /** Rebuilds Follow list only when flying set changes, and marks graphics choice. */
    update({ flying = [], followId: current = null, quality = 'low', hasPartner = false } = {}) {
      const ids = flying.join('|');
      if (ids !== lastIds) {
        lastIds = ids;
        clear(followSelect);
        followSelect.append(h('option', { value: '' }, 'None'), ...flying.map((id) => h('option', { value: id }, id)));
      }
      const want = current && flying.includes(current) ? current : '';
      if (followSelect.value !== want) followSelect.value = want;
      if (quality && quality !== currentQuality) {
        syncQuality(quality);
      }
      const nextPartner = Boolean(hasPartner);
      if (nextPartner !== currentHasPartner) {
        currentHasPartner = nextPartner;
        if (!currentHasPartner && camState.aim === 'padlock_lead') {
          camState = { ...camState, aim: 'boresight' };
        }
        syncUi();
      }
    },
    setCamera(nextState) {
      // The 3D view calls this every frame: only a real change rebuilds the buttons, or a click while the sim runs lands
      // on a button already replaced and is lost (the owner's ruling: Rwy 29L did nothing in the cockpit).
      const next = { ...camState, ...nextState };
      if (['mount', 'preset', 'aim', 'seat'].every((k) => next[k] === camState[k])) return;
      camState = next;
      syncUi();
    },
    setView(id) {
      const converted = stateFromLegacy(id, followSelect.value);
      camState = { ...camState, ...converted };
      syncUi();
    },
    setNote(text) {
      if (note.textContent !== text) note.textContent = text ?? '';
    },
    getCamera() {
      return { ...camState };
    },
    dispose() {
      for (const off of listeners.splice(0)) off();
      element.remove?.();
    },
  };
}
