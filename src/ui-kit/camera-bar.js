// The pieces of a 3D camera bar and segmented pill groups (ui-kit v2, TR-276): rows of segmented "pills" and the
// keyboard-hint line laid over a 3D view. Default `prefix = 'ui'` uses `.ui-pill-group`, `.ui-pill` and `.ui-kbd`
// styled in base.css; custom prefixes emit only `${prefix}-group`, `${prefix}-pill` and `${prefix}-kbd` so existing
// modules (Debrief, Model Showcase, Run-In Sim) experience zero visual bleed. Display only: no flight math.
import { h } from './dom.js';

const pillClass = (base, prefix, suffix) => (prefix && prefix !== 'ui' ? `${prefix}-${suffix}` : base);

/**
 * One segmented group of pills where a single one is lit.
 * - Default `role: 'group'` uses `aria-pressed` (backward-compatible with existing 3D camera bars).
 * - Optional `role: 'radiogroup'` uses `role="radio"`, `aria-checked`, roving `tabIndex`, and Arrow/Home/End keys.
 * - Optional `keepFocusableDisabled: true` uses `aria-disabled="true"` so disabled reasons remain focusable and
 *   hoverable; default `false` uses native `disabled`.
 * items: [{ id, label, title? }]. onPick(id) is called when a non-active, enabled pill is chosen.
 * Returns { element, set(active, { disabled }) }: pills are made once; set only changes attributes.
 * @param {{
 *   prefix?: string,
 *   label: string,
 *   items: Array<{ id: any, label: string, title?: string }>,
 *   onPick: (id: any) => void,
 *   role?: 'group' | 'radiogroup',
 *   keepFocusableDisabled?: boolean,
 *   onDisabledPick?: (id: any, reason: string) => void,
 * }} options
 */
export function createPillGroup({
  prefix = 'ui',
  label,
  items,
  onPick,
  role = 'group',
  keepFocusableDisabled = false,
  onDisabledPick = null,
}) {
  const isRadio = role === 'radiogroup';
  const stateAttr = isRadio ? 'aria-checked' : 'aria-pressed';
  const pills = new Map();
  const ordered = [];
  const element = h('div', {
    class: pillClass('ui-pill-group', prefix, 'group'),
    role,
    'aria-label': label,
  });

  const isDisabled = (entry) => (keepFocusableDisabled
    ? entry.pill.getAttribute('aria-disabled') === 'true'
    : Boolean(entry.pill.disabled));

  const pickEntry = (entry) => {
    if (isDisabled(entry)) {
      onDisabledPick?.(entry.id, entry.pill.title ?? '');
      return;
    }
    if (entry.pill.getAttribute(stateAttr) !== 'true') onPick(entry.id);
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const props = {
      type: 'button',
      class: pillClass('ui-pill', prefix, 'pill'),
      [stateAttr]: 'false',
      title: item.title ?? '',
    };
    if (isRadio) {
      props.role = 'radio';
      props.tabIndex = i === 0 ? 0 : -1;
    }
    const pill = /** @type {HTMLButtonElement} */ (h('button', props, item.label));
    const entry = { id: item.id, pill, title: item.title ?? '' };
    pill.addEventListener('click', () => pickEntry(entry));
    if (isRadio) {
      pill.addEventListener('keydown', (event) => {
        const key = event.key;
        if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(key)) return;
        event.preventDefault();
        const total = ordered.length;
        if (!total) return;
        const step = key === 'ArrowLeft' || key === 'ArrowUp' || key === 'End' ? -1 : 1;
        let idx = key === 'Home' ? 0 : key === 'End' ? total - 1 : (i + step + total) % total;
        for (let tries = 0; tries < total; tries += 1) {
          const candidate = ordered[idx];
          if (!isDisabled(candidate) || keepFocusableDisabled) {
            candidate.pill.focus?.();
            pickEntry(candidate);
            return;
          }
          idx = (idx + step + total) % total;
        }
      });
    }
    pills.set(item.id, entry);
    ordered.push(entry);
    element.append(pill);
  }

  return {
    element,
    set(active, { disabled = {} } = {}) {
      let hasTabStop = false;
      for (const [id, entry] of pills) {
        const on = id === active;
        const off = Object.hasOwn(disabled, id);
        const title = off ? disabled[id] : entry.title;
        if (entry.pill.getAttribute(stateAttr) !== String(on)) entry.pill.setAttribute(stateAttr, String(on));
        if (keepFocusableDisabled) {
          if (off) entry.pill.setAttribute('aria-disabled', 'true');
          else entry.pill.removeAttribute('aria-disabled');
          if (entry.pill.disabled) entry.pill.disabled = false;
        } else if (entry.pill.disabled !== off) {
          entry.pill.disabled = off;
        }
        if (entry.pill.title !== title) entry.pill.title = title;
        if (isRadio) {
          const stop = on && (!off || keepFocusableDisabled);
          entry.pill.tabIndex = stop ? 0 : -1;
          if (stop) hasTabStop = true;
        }
      }
      if (isRadio && !hasTabStop) {
        const first = ordered.find((e) => !isDisabled(e)) ?? ordered[0];
        if (first) first.pill.tabIndex = 0;
      }
    },
  };
}

/**
 * The nodes of a keyboard-hint line from parts: a plain string is text and `{ key: 'C' }` is a key cap, so
 * `[{ key: 'C' }, ' Center look']` reads "C Center look" with the C drawn as a key.
 * @param {string} prefix
 * @param {Array<string | { key: string }>} parts
 */
export function hintNodes(prefix, parts) {
  const cls = pillClass('ui-kbd', prefix, 'kbd');
  return parts.map((p) => (typeof p === 'string' ? p : h('kbd', { class: cls }, p.key)));
}
