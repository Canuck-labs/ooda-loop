// Native modal <dialog> helper (ui-kit v2, TR-276; Safari 15.4+ & Firefox compatible).
// Always opens with showModal() so the browser manages top-layer promotion, inert background and Escape dismiss
// without custom focus traps. Sets closedby="any" for native light-dismiss and includes the Safari fallback.
import { h } from './dom.js';

let nextDialogId = 1;

/**
 * Enables backdrop light-dismiss on a native <dialog>: declarative `closedby="any"` on supporting browsers, plus a
 * pointerdown + bounding-rect fallback for browsers (Safari) that do not yet support HTMLDialogElement.closedBy.
 * Returns a cleanup function that removes fallback listeners.
 * @param {HTMLDialogElement} dialog
 * @returns {() => void}
 */
export function enableDialogLightDismiss(dialog) {
  dialog.setAttribute('closedby', 'any');
  const nativeSupported = typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
  if (nativeSupported) return () => {};

  let downOnBackdrop = false;
  const isOutside = (event) => {
    const rect = dialog.getBoundingClientRect?.();
    if (!rect) return true;
    const { clientX: x, clientY: y } = event;
    return y < rect.top || y > rect.top + rect.height || x < rect.left || x > rect.left + rect.width;
  };
  const onPointerDown = (event) => {
    downOnBackdrop = event.target === dialog && isOutside(event);
  };
  const onClick = (event) => {
    if (event.target !== dialog) {
      downOnBackdrop = false;
      return;
    }
    const outside = isOutside(event);
    const shouldClose = downOnBackdrop && outside;
    downOnBackdrop = false;
    if (shouldClose && dialog.open) dialog.close();
  };
  dialog.addEventListener('pointerdown', onPointerDown);
  dialog.addEventListener('click', onClick);
  return () => {
    dialog.removeEventListener('pointerdown', onPointerDown);
    dialog.removeEventListener('click', onClick);
  };
}

/**
 * Builds an accessible native modal <dialog> with a visible header Close button, optional scope banner, scrollable
 * body, optional footer, light-dismiss, and automatic focus restoration to the opener on close.
 * @param {{
 *   title: string,
 *   scopeBanner?: string,
 *   body?: any,
 *   footer?: any,
 *   className?: string,
 *   lightDismiss?: boolean,
 *   closeLabel?: string,
 *   onOpen?: () => void,
 *   onClose?: (returnValue: string) => void,
 * }} options
 */
export function createDialog({
  title,
  scopeBanner = '',
  body = [],
  footer = [],
  className = '',
  lightDismiss = true,
  closeLabel = 'Close',
  onOpen = null,
  onClose = null,
}) {
  const titleId = `ui-dialog-title-${nextDialogId++}`;
  const titleEl = h('h2', { id: titleId, class: 'ui-dialog-title' }, title);
  // WCAG 2.5.3 (Label in Name): when custom closeLabel is supplied it should include "Close" to match visible text.
  const closeBtnProps = { type: 'button', class: 'ui-btn-compact ui-dialog-close' };
  if (closeLabel && closeLabel !== 'Close') closeBtnProps['aria-label'] = closeLabel;
  const closeBtn = /** @type {HTMLButtonElement} */ (h('button', closeBtnProps, 'Close'));
  const headEl = h('div', { class: 'ui-dialog-head' }, titleEl, closeBtn);
  const bannerEl = scopeBanner ? h('div', { class: 'ui-dialog-banner' }, scopeBanner) : null;
  const bodyNodes = Array.isArray(body) ? body : [body];
  const footerNodes = Array.isArray(footer) ? footer : [footer];
  const bodyEl = h('div', { class: 'ui-dialog-body' }, ...bodyNodes);
  const footerEl = footerNodes.filter(Boolean).length ? h('div', { class: 'ui-dialog-footer' }, ...footerNodes) : null;

  const dialog = /** @type {HTMLDialogElement} */ (
    h(
      'dialog',
      { class: className ? `ui-dialog ${className}` : 'ui-dialog', 'aria-labelledby': titleId },
      headEl,
      bannerEl,
      bodyEl,
      footerEl,
    )
  );

  /** @type {HTMLElement | null} */
  let opener = null;
  const stopLightDismiss = lightDismiss ? enableDialogLightDismiss(dialog) : () => {};

  closeBtn.addEventListener('click', () => {
    if (dialog.open) dialog.close('close');
  });

  const handleClose = () => {
    const returnFocusTo = opener;
    opener = null;
    if (returnFocusTo && returnFocusTo.isConnected !== false && !returnFocusTo.hidden && !returnFocusTo.closest?.('[hidden]')) {
      returnFocusTo.focus?.({ preventScroll: true });
    }
    onClose?.(dialog.returnValue ?? '');
  };
  dialog.addEventListener('close', handleClose);

  return {
    element: dialog,
    body: bodyEl,
    footer: footerEl,
    closeButton: closeBtn,
    get isOpen() {
      return Boolean(dialog.open);
    },
    /** @param {HTMLElement | null} [triggerEl] */
    open(triggerEl = null) {
      if (dialog.open) return;
      opener = triggerEl ?? /** @type {HTMLElement | null} */ (document.activeElement ?? null);
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.open = true;
      onOpen?.();
    },
    /** @param {string} [returnValue] */
    close(returnValue) {
      if (!dialog.open) return;
      if (typeof dialog.close === 'function') {
        if (returnValue === undefined) dialog.close();
        else dialog.close(returnValue);
      } else {
        if (returnValue !== undefined) dialog.returnValue = String(returnValue);
        dialog.open = false;
        handleClose();
      }
    },
    /** @param {string} text */
    setTitle(text) {
      titleEl.textContent = text;
    },
    dispose() {
      stopLightDismiss();
      dialog.removeEventListener('close', handleClose);
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
      dialog.remove?.();
      opener = null;
    },
  };
}
