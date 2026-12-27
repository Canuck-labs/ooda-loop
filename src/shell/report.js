// Pure DOM-free helpers for the in-app "Report a problem" flow (R20 / ALL-R18):
// sanitizes routes (stripping query strings so EP Tabletop link keys never leak), gathers page/version/browser/module
// diagnostics, formats the plain-text copy, and builds the filled-in GitHub issue link (the owner's ruling: reports are public issues).

/** The public repository whose Issues page takes the reports. */
const REPORT_REPO = 'Canuck-labs/ooda-loop';

/** GitHub refuses addresses longer than about 8,000 characters (est.); stay under that. */
const MAX_ISSUE_URL = 7500;

/**
 * Strips any query string (`?...`) from a hash route so sensitive parameters
 * (such as EP Tabletop phone-link keys `#/ep-tabletop?console&s=...&k=...`)
 * can never leave the browser in a problem report.
 * @param {string} [hash]
 */
export function sanitizeRoute(hash = '#/') {
  const raw = String(hash ?? '#/').trim().split('?')[0].trim();
  if (!raw) return '#/';
  const normalized = raw.startsWith('#') ? raw : `#${raw}`;
  return normalized.slice(0, 120);
}

/**
 * Summarizes the browser user-agent and viewport dimensions without requiring a DOM.
 * @param {{ userAgent?: string } | null} [nav]
 * @param {{ innerWidth?: number, innerHeight?: number, devicePixelRatio?: number } | null} [win]
 */
function summarizeBrowser(nav = globalThis.navigator, win = globalThis.window) {
  const ua = typeof nav?.userAgent === 'string' ? nav.userAgent.replace(/\s+/g, ' ').trim() : '';
  const dims =
    typeof win?.innerWidth === 'number' && typeof win?.innerHeight === 'number'
      ? `${Math.round(win.innerWidth)}×${Math.round(win.innerHeight)}${
          Number.isFinite(win.devicePixelRatio) && win.devicePixelRatio > 0
            ? ` @${Math.round(win.devicePixelRatio * 100) / 100}x`
            : ''
        }`
      : '';
  if (ua && dims) return `${ua.slice(0, 180)} · ${dims}`.slice(0, 240);
  return (ua || dims || 'Unknown').slice(0, 240);
}

/**
 * Collects auto-captured diagnostic fields for the problem report modal and the GitHub issue.
 * @param {{
 *   page?: string,
 *   displayVersion?: string,
 *   buildVersion?: string,
 *   hash?: string,
 *   context?: Record<string, string | number | boolean> | null,
 *   errorText?: string,
 *   browser?: string,
 * }} [options]
 */
export function collectDiagnostics({
  page = 'Home',
  displayVersion = '',
  buildVersion = 'dev',
  hash = '#/',
  context = null,
  errorText = '',
  browser,
} = {}) {
  const disp = String(displayVersion ?? '').trim();
  const build = String(buildVersion ?? '').trim();
  const version =
    disp && build && disp !== build ? `${disp} (${build})` : disp || build || 'unknown';

  /** @type {Record<string, string | number | boolean>} */
  const cleanContext = {};
  if (context && typeof context === 'object' && !Array.isArray(context)) {
    let count = 0;
    for (const [k, v] of Object.entries(context)) {
      if (count >= 15) break;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (!/^[A-Za-z0-9 _.-]{1,32}$/.test(k)) continue;
      if (v === null || v === undefined) continue;
      if (typeof v === 'number' && !Number.isFinite(v)) continue;
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
      const val = typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 160) : v;
      if (val === '') continue;
      cleanContext[k] = val;
      count += 1;
    }
  }

  const cleanErr = typeof errorText === 'string' ? errorText.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 160) : '';
  if (cleanErr && Object.keys(cleanContext).length < 15 && !('error' in cleanContext)) {
    cleanContext.error = cleanErr;
  }

  return {
    page: String(page || 'Home').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) || 'Home',
    version: version.slice(0, 80),
    route: sanitizeRoute(hash),
    browser: (typeof browser === 'string' ? browser : summarizeBrowser()).slice(0, 240),
    context: Object.keys(cleanContext).length ? cleanContext : null,
  };
}

/**
 * Formats the auto-captured diagnostics block shown in the modal preview.
 * @param {{ page: string, version: string, route: string, browser?: string, context?: Record<string, string | number | boolean> | null }} diag
 */
export function formatDiagnosticsText(diag) {
  const lines = [
    `Page: ${diag.page}`,
    `Version: ${diag.version}`,
    `Route: ${diag.route}`,
  ];
  if (diag.browser) lines.push(`Browser: ${diag.browser}`);
  for (const [k, v] of Object.entries(diag.context ?? {})) {
    lines.push(`${k}: ${v}`);
  }
  return lines.join('\n');
}

/**
 * Formats the full problem report as plain text for the "Copy report" button.
 * @param {{
 *   whatHappened?: string,
 *   expected?: string,
 *   page: string,
 *   version: string,
 *   route: string,
 *   browser?: string,
 *   context?: Record<string, string | number | boolean> | null,
 * }} payload
 */
export function formatPlainReport(payload) {
  const parts = ['OODA LOOP — Problem report', '', formatDiagnosticsText(payload)];
  const what = String(payload.whatHappened ?? '').trim();
  const expected = String(payload.expected ?? '').trim();
  if (what) parts.push('', 'What happened:', what);
  if (expected) parts.push('', 'What I expected / steps:', expected);
  return parts.join('\n');
}

/**
 * Builds GitHub's new-issue address with the title and text filled in, or null when it would be too long for a link.
 * Opening it posts nothing: the person reads it on GitHub and posts it themselves.
 * @param {Parameters<typeof formatPlainReport>[0]} payload
 * @returns {string | null}
 */
export function reportIssueUrl(payload) {
  const what = String(payload.whatHappened ?? '').trim();
  const expected = String(payload.expected ?? '').trim();
  const title = `${payload.page}: ${what.replace(/\s+/g, ' ').slice(0, 70)}`;
  const body = [
    '**What happened**', what,
    ...(expected ? ['**What I expected, or how to see it**', expected] : []),
    '**Included automatically**', `~~~~text\n${formatDiagnosticsText(payload)}\n~~~~`,
  ].join('\n\n');
  const url = `https://github.com/${REPORT_REPO}/issues/new?${new URLSearchParams({ title, body })}`;
  return url.length > MAX_ISSUE_URL ? null : url;
}
