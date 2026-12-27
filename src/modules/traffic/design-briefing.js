// Interactive /i-have-adhd Pattern Design Briefing Slide modal (TR-282).
// Built on ui-kit v2 native <dialog> (createDialog) and ARIA tabs (createTabs): Safari 15.4+ & Firefox safe,
// light-dismiss, automatic focus restoration, lazy-loaded delta map images (0.0 kB Home screen impact).
import { h } from '../../ui-kit/dom.js';
import { createDialog } from '../../ui-kit/dialog.js';
import { createTabs } from '../../ui-kit/tabs.js';
import { PATTERN_DESIGN_NOTE, PATTERN_DESIGN_PRESETS, patternDesignById } from './pattern-designs.js';

/**
 * Builds and mounts the Pattern Design Briefing Slide dialog inside `host`.
 * @param {{
 *   host: HTMLElement,
 *   onFly?: (designId: string) => void,
 *   onResetBaseline?: () => void,
 *   onToggleLines?: () => boolean,
 *   getActiveDesignId?: () => string | null,
 * }} options
 */
export function createDesignBriefingDialog({
  host,
  onFly = null,
  onResetBaseline = null,
  onToggleLines = null,
  getActiveDesignId = null,
} = {}) {
  let current = PATTERN_DESIGN_PRESETS[0];

  // Top 3-design switcher so the pilot can compare all TR-277 winners inside one slide deck.
  const switcher = createTabs({
    label: 'Pattern designs',
    className: 'db-switcher',
    items: PATTERN_DESIGN_PRESETS.map((d) => ({
      id: d.id,
      label: d.shortLabel,
      title: `${d.label} (${d.stackLabel})`,
    })),
    activeId: current.id,
    onChange: (id) => {
      const next = patternDesignById(id);
      if (next) renderDesign(next);
    },
  });

  // ADHD TL;DR header bar (1-line headline + altitude stack + guardrail badge).
  const tldrText = h('p', { class: 'db-tldr-text' });
  const stackBadge = h('span', { class: 'db-pill db-pill-stack' });
  const studyBadge = h('span', { class: 'db-pill db-pill-study' });
  const guardBadge = h('span', { class: 'db-pill' });
  const tldrCard = h(
    'section',
    { class: 'db-tldr', 'aria-label': 'Executive summary' },
    h('div', { class: 'db-tldr-meta' }, studyBadge, stackBadge, guardBadge),
    tldrText,
  );

  const experimentalNote = h('p', { class: 'notice db-experimental' }, h('strong', {}, PATTERN_DESIGN_NOTE.lead), ` ${PATTERN_DESIGN_NOTE.text}`);

  // 4-KPI impact strip vs Published CYMJ baseline.
  const kpiGrid = h('div', { class: 'db-kpis', role: 'group', 'aria-label': 'Headline impact versus Published CYMJ' });

  // Solo OHB lap time & estimated turboprop fuel-per-lap strip (260°/15 kt, 11°C std, TR-283).
  const ohbStrip = h('div', { class: 'db-ohb-strip', role: 'group', 'aria-label': 'Solo OHB lap time and estimated fuel versus Published CYMJ' });

  // Visual Briefing Slide panels: Plan Map Delta | Vertical Profile Delta | Full Config Diff.
  const planImg = /** @type {HTMLImageElement} */ (h('img', { class: 'db-slide-img', loading: 'lazy', decoding: 'async', alt: '' }));
  const planLink = /** @type {HTMLAnchorElement} */ (h('a', { class: 'db-slide-open', target: '_blank', rel: 'noopener' }, 'Open full-size image ↗'));
  const planPanel = h(
    'div',
    { class: 'db-slide-panel' },
    h(
      'figure',
      { class: 'db-slide-figure' },
      planImg,
      h(
        'figcaption',
        { class: 'db-slide-caption' },
        h('span', {}, 'Plan-view spatial delta: BLUE = risk removed · RED = risk shifted · Dashed = Published CYMJ · Solid = Candidate.'),
        planLink,
      ),
    ),
  );

  const vertImg = /** @type {HTMLImageElement} */ (h('img', { class: 'db-slide-img', loading: 'lazy', decoding: 'async', alt: '' }));
  const vertLink = /** @type {HTMLAnchorElement} */ (h('a', { class: 'db-slide-open', target: '_blank', rel: 'noopener' }, 'Open full-size image ↗'));
  const vertPanel = h(
    'div',
    { class: 'db-slide-panel' },
    h(
      'figure',
      { class: 'db-slide-figure' },
      vertImg,
      h(
        'figcaption',
        { class: 'db-slide-caption' },
        h('span', {}, 'Vertical side-profile delta (Runway & Circuit top · South Pattern & Breakouts bottom).'),
        vertLink,
      ),
    ),
  );

  const diffBody = h('tbody');
  const diffPanel = h(
    'div',
    { class: 'db-slide-panel' },
    h(
      'div',
      { class: 'db-diff-wrap' },
      h(
        'table',
        { class: 'db-diff-table' },
        h(
          'thead',
          {},
          h('tr', {}, h('th', {}, 'Scope'), h('th', {}, 'Parameter'), h('th', {}, 'Published CYMJ'), h('th', {}, 'Candidate'), h('th', {}, 'Change')),
        ),
        diffBody,
      ),
    ),
    h(
      'p',
      { class: 'db-diff-footnote' },
      'Locked across all designs: all 20 bank, speed, break-point, and other knobs stay at published CYMJ; 6/6 Hot/Cold/25 kt wind corners pass Stage 0 Engine-Out Glide & Window-vs-Base gates.',
    ),
  );

  const slideTabs = createTabs({
    label: 'Briefing slide views',
    className: 'db-slide-tabs',
    items: [
      { id: 'plan', label: 'Plan Map Delta', panel: planPanel },
      { id: 'vert', label: 'Vertical Profile Delta', panel: vertPanel },
      { id: 'diff', label: 'Full Config Diff', panel: diffPanel },
    ],
    activeId: 'plan',
  });

  // Compact /i-have-adhd "What Changed & Why It Works" list (<= 4 bullets).
  const whyList = h('ol', { class: 'db-why-list' });
  const whySection = h(
    'section',
    { class: 'db-why', 'aria-label': 'What changed and why it works' },
    h('h3', { class: 'db-why-title' }, 'What Changed & Why It Works'),
    whyList,
  );

  // Footer controls.
  const linesBtn = /** @type {HTMLButtonElement} */ (
    h(
      'button',
      {
        type: 'button',
        class: 'button db-footer-lines',
        title: 'Toggle Harvard (PAT1) and Grob (PAT_ASTRA) pattern lines on the map',
        onclick: () => {
          onToggleLines?.();
        },
      },
      'Toggle pattern lines',
    )
  );
  const resetBtn = /** @type {HTMLButtonElement} */ (
    h(
      'button',
      {
        type: 'button',
        class: 'button db-footer-reset',
        onclick: () => {
          onResetBaseline?.();
          dialog.close('reset');
        },
      },
      'Reset to Published CYMJ',
    )
  );
  const flyBtn = /** @type {HTMLButtonElement} */ (
    h(
      'button',
      {
        type: 'button',
        class: 'button primary db-footer-fly',
        onclick: () => {
          onFly?.(current.id);
          dialog.close('fly');
        },
      },
      'Fly this design',
    )
  );

  const dialog = createDialog({
    title: 'Pattern Design Briefing',
    scopeBanner: 'Blind Stage 3 · 36 × 60 min runs (baseSeed 5000) · * = 95% CI statistically significant vs Published CYMJ',
    className: 'design-briefing-dialog',
    body: [
      switcher.element,
      experimentalNote,
      tldrCard,
      kpiGrid,
      ohbStrip,
      slideTabs.element,
      planPanel,
      vertPanel,
      diffPanel,
      whySection,
    ],
    footer: [linesBtn, resetBtn, flyBtn],
  });

  function syncFooter() {
    const activeId = getActiveDesignId?.() ?? null;
    const isThisActive = activeId === current.id;
    resetBtn.hidden = !activeId;
    flyBtn.textContent = isThisActive ? 'New picture on this design' : 'Fly this design';
  }

  function renderDesign(design) {
    current = design;
    dialog.setTitle(`Briefing · ${design.label}`);
    studyBadge.textContent = design.studyTag;
    stackBadge.textContent = `Stack ${design.stackLabel}`;
    guardBadge.textContent = design.guardrail.badge;
    guardBadge.className = `db-pill db-pill-${design.guardrail.tone}`;
    tldrText.textContent = design.tldr;

    kpiGrid.replaceChildren(
      ...design.kpis.map((k) =>
        h(
          'div',
          { class: `db-kpi db-kpi-${k.tone}` },
          h('span', { class: 'db-kpi-label' }, k.label),
          h('strong', { class: 'db-kpi-value' }, k.value),
          h('span', { class: 'db-kpi-delta' }, k.delta),
        ),
      ),
    );

    const fmtMinSec = (sec) => {
      const s = Math.round(sec);
      return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
    };
    const fmtPct = (v) => (Math.abs(v) < 0.05 ? '0.0%' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`);
    const ohbTone = (lapPct, fuelPct) => {
      const worst = Math.max(lapPct, fuelPct);
      if (worst <= -1) return 'good';
      if (worst >= 15) return 'warn';
      return 'neutral';
    };
    const ohbCards = [];
    if (design.ohbPerf?.harvard) {
      const p = design.ohbPerf.harvard;
      ohbCards.push(
        h(
          'div',
          { class: `db-ohb-card db-ohb-${ohbTone(p.lapPct, p.fuelPct)}` },
          h('span', { class: 'db-ohb-label' }, 'Harvard Solo OHB (260°/15 kt)'),
          h(
            'div',
            { class: 'db-ohb-vals' },
            h('strong', {}, `${fmtMinSec(p.lapSec)} (${fmtPct(p.lapPct)})`),
            h('span', { class: 'db-ohb-fuel' }, `${p.fuelLb.toFixed(1)} lb est. (${fmtPct(p.fuelPct)})`),
          ),
        ),
      );
    }
    if (design.ohbPerf?.grob) {
      const p = design.ohbPerf.grob;
      ohbCards.push(
        h(
          'div',
          { class: `db-ohb-card db-ohb-${ohbTone(p.lapPct, p.fuelPct)}` },
          h('span', { class: 'db-ohb-label' }, 'Grob Solo OHB (260°/15 kt)'),
          h(
            'div',
            { class: 'db-ohb-vals' },
            h('strong', {}, `${fmtMinSec(p.lapSec)} (${fmtPct(p.lapPct)})`),
            h('span', { class: 'db-ohb-fuel' }, `${p.fuelLb.toFixed(1)} lb est. (${fmtPct(p.fuelPct)})`),
          ),
        ),
      );
    }
    ohbStrip.replaceChildren(...ohbCards);
    ohbStrip.hidden = ohbCards.length === 0;

    planImg.src = design.charts.planUrl;
    planImg.alt = `${design.label} plan-view spatial delta map versus Published CYMJ`;
    planLink.href = design.charts.planUrl;

    vertImg.src = design.charts.vertUrl;
    vertImg.alt = `${design.label} vertical profile delta map versus Published CYMJ`;
    vertLink.href = design.charts.vertUrl;

    diffBody.replaceChildren(
      ...design.diffs.map((row) =>
        h(
          'tr',
          {},
          h('td', { class: 'db-diff-scope' }, row.scope),
          h('td', {}, row.param),
          h('td', { class: 'db-diff-muted' }, row.baseline),
          h('td', { class: 'db-diff-cand' }, row.candidate),
          h('td', { class: 'db-diff-chg' }, row.change),
        ),
      ),
    );

    whyList.replaceChildren(...design.whyBullets.map((line) => h('li', {}, line)));
    syncFooter();
  }

  renderDesign(current);
  host?.append(dialog.element);

  return {
    element: dialog.element,
    /** Opens the briefing modal on `designId` (defaults to the first preset if not a design id). */
    open(designId = null, triggerEl = null) {
      const target = patternDesignById(designId) ?? current ?? PATTERN_DESIGN_PRESETS[0];
      switcher.select(target.id, { silent: true });
      renderDesign(target);
      dialog.open(triggerEl);
    },
    close() {
      dialog.close();
    },
    dispose() {
      switcher.dispose();
      slideTabs.dispose();
      dialog.dispose();
      dialog.element.remove();
    },
  };
}
