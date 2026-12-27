// The one settings menu every module screen keeps its own tuning numbers
// behind (R22). App-wide choices stay in the header's Settings dialog. It starts closed, so the screen shows only
// the essentials, and it opens in the page flow like any other panel, so it never covers a control (R2, #34).
// Escape closes it. Opt-in v2 options (`searchable`, `chips`, `countModified`, `menu.item()`) add live instant
// filtering, category chips, a Modified (N) counter badge, and inline 1-line hints without affecting callers that
// omit them (TR-276). See specs/SPEC-ui-kit.md.
import { h } from './dom.js';
import { createPanel } from './panel.js';

let nextFilterId = 1;
let nextRowHintId = 1;

const firstInputIn = (node) => {
  if (!node) return null;
  if (node.tagName === 'INPUT' || node.tagName === 'SELECT' || node.tagName === 'TEXTAREA') return node;
  for (const child of node.childNodes ?? []) {
    const found = firstInputIn(child);
    if (found) return found;
  }
  return null;
};

/**
 * @param {{
 *   title?: string,
 *   collapsed?: boolean,
 *   onReset?: () => void,
 *   resetLabel?: string,
 *   onToggle?: (collapsed: boolean) => void,
 *   searchable?: boolean | { placeholder?: string, label?: string },
 *   chips?: boolean,
 *   countModified?: (() => number) | null,
 * }} [options]
 */
export function createSettingsMenu({
  title = 'Module settings',
  collapsed = true,
  onReset,
  resetLabel = 'Reset to defaults',
  onToggle,
  searchable = false,
  chips = false,
  countModified = null,
} = {}) {
  const panel = createPanel({
    title,
    collapsed,
    onToggle: (isCollapsed) => {
      if (!isCollapsed && searchable) refreshFilter();
      onToggle?.(isCollapsed);
    },
  });

  // Optional Modified (N) badge inside the panel toggle header (with screen-reader context)
  /** @type {HTMLElement | null} */
  let modBadge = null;
  /** @type {HTMLElement | null} */
  let modBadgeNum = null;
  let modifiedCount = 0;
  const ensureModBadge = () => {
    if (modBadge) return modBadge;
    modBadgeNum = h('span', {}, '0');
    modBadge = h('span', { class: 'settings-mod-badge', hidden: true }, modBadgeNum, h('span', { class: 'visually-hidden' }, ' modified'));
    panel.button.appendChild(modBadge);
    return modBadge;
  };
  if (countModified) ensureModBadge();

  // Optional instant search & category filter bar (opt-in so legacy callers keep exact existing DOM)
  let query = '';
  let activeCategory = 'all';
  /** @type {HTMLInputElement | null} */
  let filterInput = null;
  /** @type {HTMLElement | null} */
  let chipsRow = null;
  /** @type {HTMLElement | null} */
  let countLine = null;
  /** @type {HTMLElement | null} */
  let emptyBox = null;
  /** @type {HTMLElement | null} */
  let emptyTitle = null;

  const sections = []; // { fieldset, category, title }
  const chipButtons = new Map(); // category -> button
  const itemMeta = new WeakMap(); // element -> { keywords: string }

  const updateCountLine = (shown, total) => {
    if (!countLine) return;
    const modPart = modifiedCount > 0 ? ` · ${modifiedCount} modified` : '';
    countLine.textContent = `Showing ${shown} of ${total}${modPart}`;
  };

  const syncChipStates = () => {
    for (const [cat, btn] of chipButtons) {
      btn.setAttribute('aria-pressed', String(cat === activeCategory));
    }
  };

  const addChip = (cat, label) => {
    if (!chipsRow || chipButtons.has(cat)) return;
    const btn = /** @type {HTMLButtonElement} */ (
      h('button', { type: 'button', class: 'settings-chip', 'aria-pressed': String(cat === activeCategory) }, label)
    );
    btn.addEventListener('click', () => {
      activeCategory = cat;
      syncChipStates();
      refreshFilter();
    });
    chipButtons.set(cat, btn);
    chipsRow.appendChild(btn);
  };

  if (searchable) {
    const cfg = typeof searchable === 'object' ? searchable : {};
    const filterId = `settings-filter-${nextFilterId++}`;
    const filterLabel = cfg.label ?? 'Filter settings';
    const placeholder = cfg.placeholder ?? 'Filter settings...';
    filterInput = /** @type {HTMLInputElement} */ (
      h('input', {
        type: 'search',
        id: filterId,
        class: 'settings-filter-input',
        placeholder,
        autocomplete: 'off',
      })
    );
    filterInput.addEventListener('input', () => {
      query = filterInput.value;
      refreshFilter();
    });
    countLine = h('p', { class: 'settings-count', role: 'status', 'aria-live': 'polite' });
    const searchChildren = [h('label', { for: filterId, class: 'visually-hidden' }, filterLabel), filterInput];
    if (chips) {
      chipsRow = h('div', { class: 'settings-chips', role: 'group', 'aria-label': 'Setting categories' });
      addChip('all', 'All');
      searchChildren.push(chipsRow);
    }
    searchChildren.push(countLine);
    panel.body.appendChild(h('div', { class: 'settings-search' }, ...searchChildren));

    emptyTitle = h('strong', {}, 'No matching settings');
    const clearBtn = /** @type {HTMLButtonElement} */ (
      h('button', { type: 'button', class: 'ui-btn-compact primary' }, 'Clear filter')
    );
    clearBtn.addEventListener('click', () => {
      clearFilter();
      filterInput?.focus?.({ preventScroll: true });
    });
    emptyBox = h('div', { class: 'settings-empty', hidden: true }, emptyTitle, clearBtn);
  }

  // Sections and anything else the module adds go here, ahead of the Reset button.
  const body = h('div', { class: 'settings-body' });
  panel.body.appendChild(body);
  if (emptyBox) panel.body.appendChild(emptyBox);
  if (onReset) {
    panel.body.appendChild(
      h('div', { class: 'settings-footer' }, h('button', { type: 'button', class: 'settings-reset', onclick: () => onReset() }, resetLabel)),
    );
  }

  function setModifiedCount(count) {
    modifiedCount = Math.max(0, Number(count) || 0);
    const badge = ensureModBadge();
    if (modBadgeNum) modBadgeNum.textContent = String(modifiedCount);
    badge.hidden = modifiedCount === 0;
    if (searchable) refreshFilter();
  }

  function refreshFilter() {
    if (countModified) {
      const next = Math.max(0, Number(countModified()) || 0);
      modifiedCount = next;
      if (modBadge) {
        if (modBadgeNum) modBadgeNum.textContent = String(next);
        modBadge.hidden = next === 0;
      }
    }
    if (!searchable) return;
    const q = query.trim().toLowerCase();
    let total = 0;
    let shown = 0;

    for (const sec of sections) {
      const catMatches = activeCategory === 'all' || sec.category === activeCategory;
      let secShown = 0;
      for (const child of sec.fieldset.childNodes ?? []) {
        if (!child.tagName || child.tagName === 'LEGEND') continue;
        total += 1;
        const meta = itemMeta.get(child);
        const haystack = `${child.textContent ?? ''} ${meta?.keywords ?? ''} ${sec.title}`.toLowerCase();
        const visible = catMatches && (!q || haystack.includes(q));
        child.hidden = !visible;
        if (visible) {
          secShown += 1;
          shown += 1;
        }
      }
      sec.fieldset.hidden = secShown === 0;
    }

    updateCountLine(shown, total);
    if (emptyBox && emptyTitle) {
      const isEmpty = total > 0 && shown === 0;
      emptyBox.hidden = !isEmpty;
      if (isEmpty) {
        emptyTitle.textContent = q ? `No settings match "${query.trim()}"` : 'No settings in this category';
      }
    }
  }

  function setFilter(nextQuery) {
    query = String(nextQuery ?? '');
    if (filterInput && filterInput.value !== query) filterInput.value = query;
    refreshFilter();
  }

  function clearFilter() {
    query = '';
    activeCategory = 'all';
    if (filterInput) filterInput.value = '';
    syncChipStates();
    refreshFilter();
  }

  // Escape inside the open menu closes it and puts focus back on its header, as a dialog would.
  // When searching with a non-empty filter, the first Escape clears the filter instead.
  panel.element.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || panel.collapsed) return;
    if (searchable && filterInput && event.target === filterInput && query.trim() !== '') {
      event.preventDefault();
      setFilter('');
      return;
    }
    event.preventDefault();
    panel.setCollapsed(true);
    onToggle?.(true);
    panel.button.focus();
  });

  // A titled group of controls. The title is text, never HTML.
  const section = (sectionTitle, { category = sectionTitle } = {}) => {
    const fieldset = h('fieldset', { class: 'settings-group' }, h('legend', {}, sectionTitle));
    body.appendChild(fieldset);
    sections.push({ fieldset, category, title: sectionTitle });
    if (searchable && chips) addChip(category, sectionTitle);
    return fieldset;
  };

  // Optional row wrapper attaching an always-readable 1-line inline hint (linked via aria-describedby) and
  // modified-row highlight.
  const item = (control, { hint = '', keywords = '', modified = false } = {}) => {
    let hintEl = null;
    if (hint) {
      const hintId = `settings-row-hint-${nextRowHintId++}`;
      hintEl = h('p', { class: 'settings-row-hint', id: hintId }, hint);
      const target = control?.tagName === 'FIELDSET' ? control : firstInputIn(control);
      if (target) {
        const existing = target.getAttribute('aria-describedby');
        target.setAttribute('aria-describedby', [existing, hintId].filter(Boolean).join(' '));
      }
    }
    const row = h('div', { class: modified ? 'settings-row is-modified' : 'settings-row' }, control, hintEl);
    itemMeta.set(row, { keywords: `${hint} ${keywords}`.trim() });
    return {
      element: row,
      setModified(on) {
        row.classList.toggle('is-modified', Boolean(on));
      },
    };
  };

  return {
    element: panel.element,
    body,
    button: panel.button,
    section,
    item,
    get collapsed() {
      return panel.collapsed;
    },
    setCollapsed(next) {
      panel.setCollapsed(next);
      if (!panel.collapsed && searchable) refreshFilter();
    },
    setModifiedCount,
    setFilter,
    clearFilter,
    refreshFilter,
  };
}
