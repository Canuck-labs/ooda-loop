// Lazy-loaded in-app "Report a problem" modal dialog (R20 / ALL-R18).
// Built on ui-kit/dialog.js + ui-kit/dom.js: auto-captures page, version, sanitized
// route, browser and active module context; says the report is public, then opens it filled in
// on GitHub, where the person posts it; always provides a 1-click "Copy report" fallback.

import { h } from '../ui-kit/dom.js';
import { createDialog } from '../ui-kit/dialog.js';
import { collectDiagnostics, formatDiagnosticsText, formatPlainReport, reportIssueUrl } from './report.js';

const FORM_ID = 'report-problem-form';

/** @type {ReturnType<typeof createReportDialog> | null} */
let sharedDialog = null;

function createReportDialog() {
  let diagnostics = collectDiagnostics();
  let lastOpened = false;

  const whatInput = /** @type {HTMLTextAreaElement} */ (
    h('textarea', {
      id: 'report-what',
      name: 'whatHappened',
      rows: 4,
      required: true,
      maxlength: 4000,
      placeholder: 'What were you doing, and what went wrong?',
    })
  );
  const expectedInput = /** @type {HTMLTextAreaElement} */ (
    h('textarea', {
      id: 'report-expected',
      name: 'expected',
      rows: 3,
      maxlength: 2000,
      placeholder: 'Optional: what you expected to happen, or steps to see it again',
    })
  );
  const previewPre = h('pre', { class: 'report-preview' });
  const detailsEl = /** @type {HTMLDetailsElement} */ (
    h(
      'details',
      { class: 'report-details' },
      h('summary', {}, 'Included automatically (page, version, setup)'),
      previewPre,
    )
  );

  const statusEl = h('p', { class: 'report-status', role: 'status', 'aria-live': 'polite', hidden: true });

  const copyFallbackArea = /** @type {HTMLTextAreaElement} */ (
    h('textarea', {
      class: 'report-copy-area',
      rows: 6,
      readonly: true,
      'aria-label': 'Report text to copy',
    })
  );
  const copyFallbackBox = h(
    'div',
    { class: 'report-copy-fallback', hidden: true },
    h('p', { class: 'fine' }, 'Clipboard access was blocked. Select all and copy (Ctrl/Cmd+C):'),
    copyFallbackArea,
  );

  const copyBtn = /** @type {HTMLButtonElement} */ (
    h('button', { type: 'button', class: 'report-copy-btn' }, 'Copy report')
  );
  const cancelBtn = /** @type {HTMLButtonElement} */ (
    h('button', { type: 'button' }, 'Cancel')
  );
  const sendBtn = /** @type {HTMLButtonElement} */ (
    h('button', { type: 'submit', form: FORM_ID, class: 'primary' }, 'Continue to GitHub')
  );

  function setStatus(text, kind = '') {
    statusEl.textContent = text;
    statusEl.className = kind ? `report-status is-${kind}` : 'report-status';
    statusEl.hidden = !text;
  }

  function currentPayload() {
    return {
      whatHappened: whatInput.value,
      expected: expectedInput.value,
      ...diagnostics,
    };
  }

  const form = /** @type {HTMLFormElement} */ (
    h(
      'form',
      { id: FORM_ID, class: 'report-form', novalidate: true },
      h('p', { class: 'notice report-public' }, h('strong', {}, 'Reports are public.'),
        " This opens a filled-in report on GitHub, where anyone can read it. Leave out names, contact details and anything that isn't public. You need a free GitHub account, and nothing is posted until you post it there."),
      h('div', { class: 'report-field' }, h('label', { for: 'report-what' }, 'What happened? (required)'), whatInput),
      h('div', { class: 'report-field' }, h('label', { for: 'report-expected' }, 'What you expected / how to see it (optional)'), expectedInput),
      detailsEl,
      statusEl,
      copyFallbackBox,
    )
  );

  const dialog = createDialog({
    title: 'Report a problem',
    className: 'report-dialog',
    body: form,
    footer: [copyBtn, cancelBtn, sendBtn],
  });

  cancelBtn.addEventListener('click', () => dialog.close('cancel'));

  copyBtn.addEventListener('click', async () => {
    const plain = formatPlainReport(currentPayload());
    copyFallbackBox.hidden = true;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(plain);
      setStatus('Report copied to clipboard.', 'ok');
    } catch {
      copyFallbackArea.value = plain;
      copyFallbackBox.hidden = false;
      copyFallbackArea.focus();
      copyFallbackArea.select();
      setStatus('Select and copy the text below.', 'warn');
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (whatInput.value.trim().length < 5) {
      setStatus('Please describe what happened (at least 5 characters).', 'warn');
      whatInput.focus();
      return;
    }
    copyFallbackBox.hidden = true;
    const url = reportIssueUrl(currentPayload());
    copyBtn.classList.toggle('is-suggested', !url);
    if (!url) {
      setStatus('This report is too long to fill in for you. Shorten it, or use "Copy report" and paste it into GitHub.', 'warn');
      return;
    }
    window.open(url, '_blank', 'noopener');
    lastOpened = true;
    cancelBtn.textContent = 'Close';
    setStatus('GitHub opened in a new tab. Check the report there, then post it.', 'ok');
  });

  document.body.append(dialog.element);

  return {
    /**
     * @param {{
     *   page?: string,
     *   displayVersion?: string,
     *   buildVersion?: string,
     *   hash?: string,
     *   context?: Record<string, string | number | boolean> | null,
     *   errorText?: string,
     *   triggerEl?: HTMLElement | null,
     * }} [options]
     */
    open(options = {}) {
      if (lastOpened) {
        whatInput.value = '';
        expectedInput.value = '';
        lastOpened = false;
      }
      diagnostics = collectDiagnostics(options);
      previewPre.textContent = formatDiagnosticsText(diagnostics);
      detailsEl.open = false;
      copyFallbackBox.hidden = true;
      copyBtn.classList.remove('is-suggested');
      cancelBtn.textContent = 'Cancel';
      setStatus('', '');
      dialog.open(options.triggerEl ?? null);
      whatInput.focus({ preventScroll: true });
    },
    dispose() {
      dialog.dispose();
    },
  };
}

/**
 * Opens the shared "Report a problem" modal dialog, creating it lazily on first use.
 * @param {{
 *   page?: string,
 *   displayVersion?: string,
 *   buildVersion?: string,
 *   hash?: string,
 *   context?: Record<string, string | number | boolean> | null,
 *   errorText?: string,
 *   triggerEl?: HTMLElement | null,
 * }} [options]
 */
export function openReportDialog(options = {}) {
  sharedDialog ??= createReportDialog();
  sharedDialog.open(options);
}
