// Exclusive floating popovers with viewport-clamped placement (ui-kit v2, TR-276).
// Promotes SOF's exclusive parent/child dropdown manager (sof/dropdown.js) and Debrief's viewport-clamping
// placer (debrief/layout.js:place()) into one Safari 15.4+ & Firefox compatible helper with zero external libs.
// Does NOT apply role="menu" or aria-haspopup unless explicitly requested (plain disclosure popover pattern).

let nextPopoverId = 1;

function resolveBoundary(boundary) {
  const el = typeof boundary === 'function' ? boundary() : boundary;
  const rect = el?.getBoundingClientRect?.();
  if (rect && rect.width > 0 && rect.height > 0) return rect;
  const width = globalThis.innerWidth ?? 1280;
  const height = globalThis.innerHeight ?? 800;
  return { left: 0, top: 0, right: width, bottom: height, width, height };
}

/**
 * Places a visible floating `panel` beside `trigger`, flipping block/inline direction when it would overflow
 * `boundary` (default viewport) and clamping `maxWidth` / `maxHeight` so tall popovers scroll internally.
 * @param {HTMLElement} panel
 * @param {HTMLElement | null} trigger
 * @param {{
 *   boundary?: HTMLElement | (() => HTMLElement | null) | null,
 *   placement?: 'bottom' | 'top' | 'right' | 'left',
 *   align?: 'start' | 'end' | 'center',
 *   offset?: number,
 *   pad?: number,
 *   minHeight?: number,
 * }} [options]
 */
export function placePopover(
  panel,
  trigger,
  { boundary = null, placement = 'bottom', align = 'start', offset = 6, pad = 8, minHeight = 140 } = {},
) {
  if (!panel || !trigger || !panel.style) return;
  const bound = resolveBoundary(boundary);
  const trig = trigger.getBoundingClientRect?.();
  if (!trig) return;

  const maxW = Math.max(160, Math.floor(bound.width - pad * 2));
  panel.style.maxWidth = `${maxW}px`;
  panel.style.maxHeight = `${Math.max(minHeight, Math.floor(bound.height - pad * 2))}px`;

  // Probe containing-block origin (handles both offsetParent and ancestors with backdrop-filter/transform creating a
  // containing block for position:fixed) before measuring and positioning.
  panel.style.left = '0px';
  panel.style.top = '0px';
  panel.style.right = 'auto';
  panel.style.bottom = 'auto';
  const box = panel.getBoundingClientRect?.();
  if (!box) return;
  const originX = box.left;
  const originY = box.top;
  const pw = box.width || Math.min(320, maxW);
  const ph = box.height || minHeight;

  let left = trig.left;
  let top = trig.bottom + offset;
  let availH = bound.bottom - pad - top;
  let openTop = false;

  if (placement === 'bottom' || placement === 'top') {
    const spaceBelow = bound.bottom - pad - (trig.bottom + offset);
    const spaceAbove = (trig.top - offset) - (bound.top + pad);
    openTop = placement === 'top'
      ? (spaceAbove >= ph || spaceAbove >= spaceBelow)
      : (spaceBelow < ph && spaceAbove > spaceBelow);

    if (openTop) {
      availH = Math.max(minHeight, spaceAbove);
      top = Math.max(bound.top + pad, trig.top - offset - Math.min(ph, availH));
    } else {
      availH = Math.max(minHeight, spaceBelow);
      top = trig.bottom + offset;
    }

    if (align === 'end') left = trig.right - pw;
    else if (align === 'center') left = trig.left + (trig.width - pw) / 2;
    else left = trig.left;
  } else {
    const spaceRight = bound.right - pad - (trig.right + offset);
    const spaceLeft = (trig.left - offset) - (bound.left + pad);
    const openLeft = placement === 'left'
      ? (spaceLeft >= pw || spaceLeft >= spaceRight)
      : (spaceRight < pw && spaceLeft > spaceRight);

    left = openLeft ? trig.left - offset - pw : trig.right + offset;
    top = align === 'end' ? trig.bottom - ph : align === 'center' ? trig.top + (trig.height - ph) / 2 : trig.top;
    availH = Math.max(minHeight, bound.bottom - pad - Math.max(bound.top + pad, top));
  }

  const clampedLeft = Math.min(Math.max(left, bound.left + pad), Math.max(bound.left + pad, bound.right - pad - pw));
  const clampedTop = Math.min(Math.max(top, bound.top + pad), Math.max(bound.top + pad, bound.bottom - pad - Math.min(ph, availH)));
  const maxByViewport = bound.bottom - pad - clampedTop;
  const maxByPlacement = openTop ? Math.min(availH, (trig.top - offset) - clampedTop) : maxByViewport;
  const finalMaxH = Math.max(minHeight, Math.floor(Math.min(maxByViewport, maxByPlacement)));

  panel.style.left = `${Math.round(clampedLeft - originX)}px`;
  panel.style.top = `${Math.round(clampedTop - originY)}px`;
  panel.style.right = 'auto';
  panel.style.bottom = 'auto';
  panel.style.maxHeight = `${finalMaxH}px`;
}

/**
 * Manages exclusive popovers with parent/child nesting, outside-click dismiss, Escape dismiss with focus return,
 * and automatic viewport clamping on open and resize.
 * Pass `listen: app.listen` inside a module so document/window listeners end automatically on unmount.
 * @param {{
 *   listen?: (target: EventTarget, type: string, handler: EventListener, options?: any) => () => void,
 *   boundary?: HTMLElement | (() => HTMLElement | null) | null,
 * }} [options]
 */
export function createPopoverManager({ listen = null, boundary = null } = {}) {
  const all = new Set();
  const cleanups = [];

  const attach = (target, type, handler, options) => {
    if (!target?.addEventListener) return () => {};
    if (listen) {
      const stop = listen(target, type, handler, options);
      cleanups.push(stop);
      return stop;
    }
    target.addEventListener(type, handler, options);
    const stop = () => target.removeEventListener(type, handler, options);
    cleanups.push(stop);
    return stop;
  };

  const containsNode = (container, target) => Boolean(container && target && container.contains?.(target));
  const isDirectAncestor = (parentPop, childPop) =>
    parentPop !== childPop && (containsNode(parentPop.scope, childPop.scope) || containsNode(parentPop.panel, childPop.trigger));
  const isAncestorOf = (parentPop, childPop) => {
    if (isDirectAncestor(parentPop, childPop)) return true;
    const seen = new Set([parentPop]);
    const queue = [...all].filter((p) => isDirectAncestor(parentPop, p));
    while (queue.length) {
      const cur = queue.shift();
      if (cur === childPop) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of all) {
        if (!seen.has(next) && isDirectAncestor(cur, next)) queue.push(next);
      }
    }
    return false;
  };
  const containsInTree = (pop, target) => {
    if (containsNode(pop.scope, target) || containsNode(pop.panel, target) || containsNode(pop.trigger, target)) return true;
    for (const other of all) {
      if (other.isOpen && isAncestorOf(pop, other)) {
        if (containsNode(other.scope, target) || containsNode(other.panel, target) || containsNode(other.trigger, target)) return true;
      }
    }
    return false;
  };

  if (typeof document !== 'undefined') {
    attach(document, 'pointerdown', (event) => {
      const target = /** @type {Node | null} */ (event.target);
      for (const pop of [...all]) {
        if (!pop.isOpen || containsInTree(pop, target)) continue;
        pop.close({ focus: false });
      }
    });
    // Document-level Escape closes the deepest open popover so Safari (where clicking a button does not focus it)
    // still dismisses on Escape, while leaving modal <dialog open> Escape handling untouched.
    attach(document, 'keydown', (event) => {
      const ke = /** @type {KeyboardEvent} */ (event);
      if (ke.key !== 'Escape' || ke.defaultPrevented) return;
      const targetEl = /** @type {Element | null} */ (ke.target);
      if (targetEl?.closest?.('dialog[open]')) return;
      const openPops = [...all].filter((p) => p.isOpen);
      if (!openPops.length) return;
      const deepest = openPops.find((p) => !openPops.some((other) => other !== p && isAncestorOf(p, other)))
        ?? openPops[openPops.length - 1];
      ke.preventDefault();
      deepest.close({ focus: true });
    });
  }

  const placeAll = () => {
    for (const pop of all) {
      if (pop.isOpen) pop.place();
    }
  };

  if (typeof window !== 'undefined') {
    attach(window, 'resize', placeAll);
  }

  /**
   * Registers one popover controlled by `trigger`.
   * @param {{
   *   trigger: HTMLElement,
   *   panel: HTMLElement,
   *   scope?: HTMLElement | null,
   *   labels?: [string, string] | null,
   *   placement?: 'bottom' | 'top' | 'right' | 'left',
   *   align?: 'start' | 'end' | 'center',
   *   offset?: number,
   *   role?: string | null,
   *   ariaLabel?: string,
   *   focusOnOpen?: (() => HTMLElement | null) | null,
   *   focusTarget?: (() => HTMLElement | null) | null,
   *   onToggle?: ((open: boolean) => void) | null,
   *   autoPlace?: boolean,
   * }} config
   */
  function create({
    trigger,
    panel,
    scope = null,
    labels = null,
    placement = 'bottom',
    align = 'start',
    offset = 6,
    role = 'dialog',
    ariaLabel = '',
    focusOnOpen = null,
    focusTarget = null,
    onToggle = null,
    autoPlace = true,
  }) {
    const effectiveScope = scope ?? trigger.parentElement ?? panel;
    if (!panel.id) panel.id = `ui-popover-${nextPopoverId++}`;
    panel.classList?.add('ui-popover');
    panel.hidden = true;
    if (role) {
      panel.setAttribute('role', role);
      if (role === 'dialog') panel.setAttribute('aria-modal', 'false');
    }
    const effectiveLabel = ariaLabel
      || (role === 'dialog' && !panel.getAttribute('aria-label') && !panel.getAttribute('aria-labelledby')
        ? (trigger.getAttribute('aria-label') || trigger.textContent?.trim() || '')
        : '');
    if (effectiveLabel) panel.setAttribute('aria-label', effectiveLabel);
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', panel.id);

    let isOpen = false;
    let words = labels;

    const paintTrigger = () => {
      trigger.setAttribute('aria-expanded', String(isOpen));
      if (words) {
        const nextText = words[isOpen ? 1 : 0];
        if (trigger.textContent !== nextText) trigger.textContent = nextText;
      }
    };

    const place = () => {
      if (!autoPlace || !isOpen) return;
      placePopover(panel, trigger, { boundary, placement, align, offset });
    };

    const drop = {
      scope: effectiveScope,
      panel,
      trigger,
      element: panel,
      get isOpen() {
        return isOpen;
      },
      place,
      open() {
        if (isOpen) return;
        for (const other of [...all]) {
          if (other !== drop && other.isOpen && !isAncestorOf(other, drop)) {
            other.close({ focus: false });
          }
        }
        isOpen = true;
        panel.hidden = false;
        paintTrigger();
        place();
        onToggle?.(true);
        const firstFocus = focusOnOpen?.();
        if (firstFocus && !firstFocus.hidden) firstFocus.focus?.({ preventScroll: true });
      },
      close({ focus = false } = {}) {
        if (!isOpen) return;
        isOpen = false;
        panel.hidden = true;
        paintTrigger();
        for (const other of [...all]) {
          if (other !== drop && other.isOpen && isAncestorOf(drop, other)) {
            other.close({ focus: false });
          }
        }
        onToggle?.(false);
        if (focus) (focusTarget?.() ?? trigger)?.focus?.({ preventScroll: true });
      },
      toggle() {
        if (isOpen) drop.close({ focus: true });
        else drop.open();
      },
      /** @param {[string, string] | null} next */
      setLabels(next) {
        words = next;
        paintTrigger();
      },
      dispose() {
        all.delete(drop);
        trigger.removeEventListener('click', onTriggerClick);
        effectiveScope.removeEventListener('keydown', onKeyDown);
        if (panel !== effectiveScope) panel.removeEventListener('keydown', onKeyDown);
      },
    };

    const onTriggerClick = () => drop.toggle();
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !isOpen) return;
      event.preventDefault();
      event.stopPropagation();
      drop.close({ focus: true });
    };

    trigger.addEventListener('click', onTriggerClick);
    effectiveScope.addEventListener('keydown', onKeyDown);
    if (panel !== effectiveScope) panel.addEventListener('keydown', onKeyDown);

    paintTrigger();
    all.add(drop);
    return drop;
  }

  function closeAll({ focus = false } = {}) {
    for (const pop of [...all]) {
      if (pop.isOpen) pop.close({ focus });
    }
  }

  function dispose() {
    closeAll({ focus: false });
    for (const pop of [...all]) pop.dispose();
    all.clear();
    for (const stop of cleanups.splice(0)) stop();
  }

  return { create, closeAll, placeAll, dispose };
}
