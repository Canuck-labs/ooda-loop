// Accessible single-row ARIA tabs and roving-tabindex radio groups (ui-kit v2, TR-276).
// Uses roving tabIndex + Arrow/Home/End keys + standard `hidden` on inactive panels so keyboard navigation works
// identically on Chrome, Firefox, and Safari 15.4+ without focusgroup or hidden="until-found" polyfills.
import { h } from './dom.js';

let nextTabId = 1;

/**
 * Builds an accessible single-row ARIA tablist (`role="tablist"`, `<button type="button" role="tab">`).
 * Does not put `aria-controls` on tabs; links each panel with `role="tabpanel"` and `aria-labelledby={tabId}`,
 * setting `panel.hidden` immediately in initial DOM so panels never flash overlapped.
 * @param {{
 *   label: string,
 *   items: Array<{ id: string, label: string, panel?: HTMLElement | null, title?: string, disabled?: boolean }>,
 *   activeId?: string | null,
 *   activation?: 'automatic' | 'manual',
 *   onChange?: ((id: string) => void) | null,
 *   className?: string,
 * }} options
 */
export function createTabs({
  label,
  items,
  activeId = null,
  activation = 'automatic',
  onChange = null,
  className = '',
}) {
  const tablist = h('div', {
    class: className ? `ui-tablist ${className}` : 'ui-tablist',
    role: 'tablist',
    'aria-label': label,
  });

  const byId = new Map();
  const ordered = [];
  const firstEnabled = items.find((it) => !it.disabled) ?? items[0];
  let currentId = activeId && items.some((it) => it.id === activeId && !it.disabled) ? activeId : (firstEnabled?.id ?? null);

  for (const item of items) {
    const tabId = `ui-tab-${nextTabId++}`;
    const selected = item.id === currentId;
    const btn = /** @type {HTMLButtonElement} */ (
      h(
        'button',
        {
          type: 'button',
          class: 'ui-tab',
          id: tabId,
          role: 'tab',
          'aria-selected': String(selected),
          tabIndex: selected ? 0 : -1,
          disabled: Boolean(item.disabled),
          title: item.title ?? '',
        },
        item.label,
      )
    );
    if (item.panel) {
      item.panel.classList?.add('ui-tabpanel');
      item.panel.setAttribute('role', 'tabpanel');
      item.panel.setAttribute('aria-labelledby', tabId);
      item.panel.hidden = !selected;
    }
    const entry = { id: item.id, button: btn, panel: item.panel ?? null, title: item.title ?? '' };
    byId.set(item.id, entry);
    ordered.push(entry);
    tablist.append(btn);
  }

  function applySelection(nextId, { focus = false, silent = false } = {}) {
    const target = byId.get(nextId);
    if (!target || target.button.disabled || target.button.getAttribute('aria-disabled') === 'true') return;
    const changed = currentId !== nextId;
    currentId = nextId;
    for (const entry of ordered) {
      const on = entry.id === currentId;
      entry.button.setAttribute('aria-selected', String(on));
      entry.button.tabIndex = on ? 0 : -1;
      if (entry.panel) entry.panel.hidden = !on;
    }
    target.button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (focus) target.button.focus?.({ preventScroll: true });
    if (changed && !silent) onChange?.(currentId);
  }

  const moveFocus = (fromIdx, step, edge = null) => {
    const total = ordered.length;
    if (!total) return;
    let idx = edge === 'home' ? 0 : edge === 'end' ? total - 1 : (fromIdx + step + total) % total;
    const dir = edge === 'end' ? -1 : edge === 'home' ? 1 : step;
    for (let tries = 0; tries < total; tries += 1) {
      const cand = ordered[idx];
      if (!cand.button.disabled && cand.button.getAttribute('aria-disabled') !== 'true') {
        if (activation === 'automatic') {
          applySelection(cand.id, { focus: true });
        } else {
          for (const e of ordered) e.button.tabIndex = e === cand ? 0 : -1;
          cand.button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          cand.button.focus?.({ preventScroll: true });
        }
        return;
      }
      idx = (idx + dir + total) % total;
    }
  };

  const cleanups = [];
  ordered.forEach((entry, idx) => {
    const onClick = () => applySelection(entry.id, { focus: false });
    const onKeyDown = (event) => {
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        moveFocus(idx, 1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        moveFocus(idx, -1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        moveFocus(idx, 1, 'home');
      } else if (event.key === 'End') {
        event.preventDefault();
        moveFocus(idx, -1, 'end');
      } else if (activation === 'manual' && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        applySelection(entry.id, { focus: true });
      }
    };
    entry.button.addEventListener('click', onClick);
    entry.button.addEventListener('keydown', onKeyDown);
    cleanups.push(() => {
      entry.button.removeEventListener('click', onClick);
      entry.button.removeEventListener('keydown', onKeyDown);
    });
  });

  return {
    element: tablist,
    tablist,
    tabs: ordered.map((e) => e.button),
    get activeId() {
      return currentId;
    },
    select: applySelection,
    setDisabled(id, disabled, reason = '') {
      const entry = byId.get(id);
      if (!entry) return;
      entry.button.disabled = Boolean(disabled);
      entry.button.title = disabled && reason ? reason : entry.title;
      if (disabled && currentId === id) {
        const fallback = ordered.find((e) => !e.button.disabled);
        if (fallback) applySelection(fallback.id, { silent: false });
      }
    },
    dispose() {
      for (const stop of cleanups.splice(0)) stop();
    },
  };
}

/**
 * Wires roving-tabindex + Arrow/Home/End keyboard navigation onto an existing `[role="radiogroup"]` element whose
 * children carry `[role="radio"]`. Honors `aria-disabled="true"` by invoking `onSelect(radio, true)` without moving
 * `aria-checked`, so callers can explain why an option is temporarily unavailable.
 * @param {HTMLElement} groupEl
 * @param {{ onSelect: (radio: HTMLElement, isDisabled: boolean) => void, orientation?: 'horizontal' | 'vertical' }} options
 * @returns {() => void}
 */
export function wireRadioGroup(groupEl, { onSelect, orientation = 'horizontal' }) {
  const radios = /** @type {HTMLElement[]} */ ([...groupEl.querySelectorAll('[role="radio"]')]);
  const cleanups = [];

  const isNativeDisabled = (radio) => Boolean(/** @type {HTMLButtonElement} */ (radio).disabled);
  const isAriaDisabled = (radio) => radio.getAttribute('aria-disabled') === 'true';

  const activate = (radio, moveFocus) => {
    if (isNativeDisabled(radio)) return;
    if (isAriaDisabled(radio)) {
      if (moveFocus) radio.focus?.({ preventScroll: true });
      onSelect(radio, true);
      return;
    }
    for (const r of radios) {
      const on = r === radio;
      r.setAttribute('aria-checked', String(on));
      r.tabIndex = on ? 0 : -1;
    }
    onSelect(radio, false);
    if (moveFocus) radio.focus?.({ preventScroll: true });
  };

  const nextKeys = orientation === 'vertical' ? ['ArrowDown'] : ['ArrowRight', 'ArrowDown'];
  const prevKeys = orientation === 'vertical' ? ['ArrowUp'] : ['ArrowLeft', 'ArrowUp'];

  radios.forEach((radio, idx) => {
    const onClick = () => activate(radio, false);
    const onKeyDown = (event) => {
      if (![...nextKeys, ...prevKeys, 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const total = radios.length;
      if (!total) return;
      const step = prevKeys.includes(event.key) || event.key === 'End' ? -1 : 1;
      let ni = event.key === 'Home' ? 0 : event.key === 'End' ? total - 1 : (idx + step + total) % total;
      for (let tries = 0; tries < total; tries += 1) {
        if (!isNativeDisabled(radios[ni])) {
          activate(radios[ni], true);
          return;
        }
        ni = (ni + step + total) % total;
      }
    };
    radio.addEventListener('click', onClick);
    radio.addEventListener('keydown', onKeyDown);
    cleanups.push(() => {
      radio.removeEventListener('click', onClick);
      radio.removeEventListener('keydown', onKeyDown);
    });
  });

  return () => {
    for (const stop of cleanups.splice(0)) stop();
  };
}
