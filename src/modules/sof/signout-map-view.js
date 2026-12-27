// The sign-out log on the map (the co-author's ruling; SOF-75). A small folding box under the
// SOF notes, over the top left of the 2D map and the 3D view: today's conflicts (amber with ⚠ and the words, never colour alone) and today's
// bookings in time order. It only shows what the sign-out log's model gives (signout-model.js buildSignoutView, for today at home); booking and
// removing stay in the Sign-out drop-down in the SOF bar. Information only, not a SOF caution.
import { h } from '../../ui-kit/dom.js';

const setText = (el, words) => {
  if (el.textContent !== words) el.textContent = words;
};

/** Returns { element, render(view) }. view: buildSignoutView's answer for today ({ statusWords, statusTone, conflicts, rows }). */
export function createSignoutMapView() {
  const summaryWords = h('span', {});
  const summary = h('summary', { class: 'sof-mapsign-summary' }, summaryWords);
  const conflicts = h('ul', { class: 'sof-mapsign-list sof-mapsign-conflicts', 'aria-label': 'Sign-out conflicts today' });
  const rows = h('ul', { class: 'sof-mapsign-list', 'aria-label': 'Signed out today, in time order' });
  const empty = h('p', { class: 'sof-mapsign-empty' }, 'Nothing signed out today.');
  const status = h('p', { class: 'sof-mapsign-status', hidden: true });
  const element = h('details', { class: 'sof-mapsign', open: true }, summary, conflicts, rows, empty, status);
  let sig = '';

  return {
    element,
    render(view) {
      const next = JSON.stringify([view.conflicts, view.rows, view.statusWords, view.statusTone]);
      if (next === sig) return;
      sig = next;
      const n = view.conflicts.length;
      setText(summaryWords, n ? `Sign-out today ⚠ ${n} conflict${n === 1 ? '' : 's'}` : 'Sign-out today');
      summary.classList.toggle('is-alert', n > 0);
      conflicts.replaceChildren(...view.conflicts.map((c) => h('li', { class: 'sof-mapsign-line is-alert' }, `⚠ ${c.text}`)));
      conflicts.hidden = n === 0;
      rows.replaceChildren(...view.rows.map((r) => h('li', { class: `sof-mapsign-line${r.alert ? ' is-alert' : ''}`, title: r.title }, r.alert ? `⚠ ${r.text}` : r.text)));
      rows.hidden = view.rows.length === 0;
      empty.hidden = view.rows.length > 0;
      // Only a problem with the shared log is said here; the full status line is in the drop-down.
      status.hidden = view.statusTone !== 'warn';
      setText(status, view.statusTone === 'warn' ? view.statusWords : '');
    },
  };
}
