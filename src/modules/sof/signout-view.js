// The airspace sign-out log's drop-down in the SOF bar (SPEC-sof, "Airspace sign-out log", SOF-74, the co-author's ruling): the page's half of
// signout-model.js and signout-store.js. A "Sign-out" button (with "⚠ 2" beside it when today's bookings conflict) opens a panel over the
// screen with: where the log is kept, the day, a short form (who, then an area and block with start and end, or a nav route with a takeoff
// time and ground speed), the conflicts (amber with ⚠ and the words, never colour alone) and the day's bookings, each with a ✕. It decides
// nothing: index.js gives it what to show. Everything people typed is drawn as text with h(), never read as HTML.
import { h } from '../../ui-kit/dom.js';
import { AREAS, BLOCKS, DEFAULT_ROUTE_KT } from './signout-model.js';

const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};
const option = (value, words, selected = false) => h('option', { value, selected }, words);
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * routeNames: the nav routes to offer. onAdd(fields) -> Promise<boolean>, onRemove(id), onCode(code), onDay(day "YYYY-MM-DD"), dropdowns.
 * Returns { element, render(view) }. view: { buttonWords, alert, statusWords, statusTone, day, conflicts: [{ key, text }], rows: [{ id, text, alert, title }],
 * code, error }.
 */
export function createSignoutView({ routeNames = [], onAdd, onRemove, onCode, onDay, dropdowns }) {
  const button = h('button', { type: 'button', class: 'sof-signout-btn', 'aria-controls': 'sof-signout-drop' }, 'Sign-out ▸');
  const status = h('p', { class: 'sof-signout-status', role: 'status' });
  const error = h('p', { class: 'sof-signout-error', role: 'alert', hidden: true });

  const dayBox = h('input', { type: 'date', class: 'sof-signout-day', 'aria-label': 'Day shown and booked', onchange: () => dayBox.value && onDay(dayBox.value) });

  // The form: who, then an area or a route.
  const member = h('input', { type: 'text', maxlength: '24', placeholder: 'Name or callsign', 'aria-label': 'Member', class: 'sof-signout-member' });
  const kindArea = h('input', { type: 'radio', name: 'sof-signout-kind', value: 'area', id: 'sof-signout-kind-area', checked: true, onchange: () => showKind() });
  const kindRoute = h('input', { type: 'radio', name: 'sof-signout-kind', value: 'route', id: 'sof-signout-kind-route', onchange: () => showKind() });
  const area = h('select', { 'aria-label': 'Area' }, ...AREAS.map((a, i) => option(a, a[0] + a.slice(1).toLowerCase(), i === 0)));
  const block = h('select', { 'aria-label': 'Block' }, ...Object.entries(BLOCKS).map(([k, b], i) => option(k, `${b.name} ${thousands(b.floorFt)}–${thousands(b.ceilingFt)} ft`, i === 0)));
  const start = h('input', { type: 'time', 'aria-label': 'Start (local)' });
  const end = h('input', { type: 'time', 'aria-label': 'End (local)' });
  const route = h('select', { 'aria-label': 'Nav route' }, ...routeNames.map((n, i) => option(n, n, i === 0)));
  const takeoff = h('input', { type: 'time', 'aria-label': 'Takeoff (local)' });
  const speed = h('input', { type: 'number', min: '60', max: '400', step: '10', value: String(DEFAULT_ROUTE_KT), 'aria-label': 'Planned ground speed, knots', class: 'sof-signout-speed', title: `Planned ground speed in knots, used to work out where the route is when. ${DEFAULT_ROUTE_KT} kt is an estimate; put in your own.` });
  const areaRow = h('div', { class: 'sof-signout-row' }, area, block, h('label', {}, 'From ', start), h('label', {}, 'to ', end));
  const routeRow = h('div', { class: 'sof-signout-row', hidden: true }, route, h('label', {}, 'Takeoff ', takeoff), h('label', {}, speed, ' kt GS'));
  const submit = h('button', { type: 'submit', class: 'sof-signout-submit' }, 'Sign out');
  const formHint = h('p', { class: 'sof-signout-hint', hidden: true });
  const form = h('form', { class: 'sof-signout-form', onsubmit: (e) => { e.preventDefault(); send(); } },
    h('div', { class: 'sof-signout-row' }, member,
      h('span', { class: 'sof-signout-kind' }, kindArea, h('label', { for: 'sof-signout-kind-area' }, 'Area'), kindRoute, h('label', { for: 'sof-signout-kind-route' }, 'Nav route'))),
    areaRow, routeRow, h('div', { class: 'sof-signout-row' }, submit, formHint));

  const conflictsHeading = h('p', { class: 'sof-log-heading' }, 'Conflicts');
  const conflicts = h('ul', { class: 'sof-signout-list sof-signout-conflicts', 'aria-label': 'Conflicts on this day' });
  const listHeading = h('p', { class: 'sof-log-heading' }, 'Signed out');
  const rows = h('ul', { class: 'sof-signout-list', 'aria-label': 'Bookings on this day, in time order' });
  const empty = h('p', { class: 'sof-log-empty' }, 'Nothing signed out on this day.');

  // Sharing: the unit's code, behind a ▸ as it is set once.
  const codeBox = h('input', { type: 'password', maxlength: '200', autocomplete: 'off', 'aria-label': 'Unit sign-out code', class: 'sof-signout-code' });
  const codeSave = h('button', { type: 'button', onclick: () => onCode(codeBox.value) }, 'Save');
  const sharing = h('details', { class: 'sof-signout-sharing' }, h('summary', {}, 'Sharing'),
    h('p', { class: 'sof-signout-hint' }, 'With the unit’s sign-out code, every SOF screen sees and adds to the same log through our relay. Leave it empty to keep the log on this computer only.'),
    h('div', { class: 'sof-signout-row' }, codeBox, codeSave));
  const note = h('p', { class: 'sof-signout-hint' },
    'Areas conflict when the same area and block overlap in time. Nav routes are flown from home and back at the ground speed given, and conflict when two come within 5 NM within 5 minutes of each other, more than 10 NM from home (estimates). Route heights are not checked. Nav routes and areas never conflict (the co-author). Information only, not a SOF caution.');

  const panel = h('div', { class: 'sof-drop sof-signout-drop', id: 'sof-signout-drop', hidden: true, role: 'group', 'aria-label': 'Airspace sign-out log' },
    h('div', { class: 'sof-signout-head' }, h('strong', {}, 'Airspace sign-out'), dayBox), status, error, form, conflictsHeading, conflicts, listHeading, rows, empty, sharing, note);
  const element = h('div', { class: 'sof-drop-host sof-signout' }, button, panel);
  let lastWords = 'Sign-out';
  const drop = dropdowns.create({ scope: element, button, labels: ['Sign-out ▸', 'Sign-out ▾'], onToggle: (open) => { panel.hidden = !open; } });
  button.addEventListener('click', () => drop.toggle());

  function showKind() {
    const isArea = kindArea.checked;
    areaRow.hidden = !isArea;
    routeRow.hidden = isArea;
  }

  let day = '';
  async function send() {
    const missing = kindArea.checked ? (!start.value || !end.value ? 'Put in the start and end times.' : '') : !takeoff.value ? 'Put in the takeoff time.' : !route.value ? 'Pick a route.' : '';
    formHint.hidden = !missing;
    setText(formHint, missing);
    if (missing) return;
    const fields = kindArea.checked
      ? { kind: 'area', member: member.value, day, area: area.value, block: block.value, start: start.value, end: end.value }
      : { kind: 'route', member: member.value, day, route: route.value, takeoff: takeoff.value, speedKt: Number(speed.value) };
    submit.disabled = true;
    try {
      if (await onAdd(fields)) {
        start.value = '';
        end.value = '';
        takeoff.value = '';
      }
    } finally {
      submit.disabled = false;
    }
  }

  let signature = '';
  return {
    element,
    render(view) {
      const words = view.buttonWords;
      if (words !== lastWords) {
        lastWords = words;
        drop.setLabels([`${words} ▸`, `${words} ▾`]);
      }
      button.classList.toggle('is-alert', Boolean(view.alert));
      const sig = JSON.stringify(view);
      if (sig === signature) return;
      signature = sig;
      day = view.day;
      if (dayBox.value !== view.day) dayBox.value = view.day;
      setText(status, view.statusWords);
      status.className = `sof-signout-status is-${view.statusTone}`;
      error.hidden = !view.error;
      setText(error, view.error ?? '');
      if (document.activeElement !== codeBox && codeBox.value !== view.code) codeBox.value = view.code;
      conflicts.replaceChildren(...view.conflicts.map((c) => h('li', { class: 'sof-log-line is-alert' }, `⚠ ${c.text}`)));
      conflictsHeading.hidden = view.conflicts.length === 0;
      conflicts.hidden = view.conflicts.length === 0;
      rows.replaceChildren(...view.rows.map((r) => h('li', { class: `sof-signout-item${r.alert ? ' is-alert' : ''}`, title: r.title ?? '' },
        h('span', {}, r.alert ? `⚠ ${r.text}` : r.text),
        h('button', { type: 'button', class: 'sof-signout-remove', 'aria-label': `Remove ${r.text}`, onclick: () => onRemove(r.id) }, '✕'))));
      empty.hidden = view.rows.length > 0;
    },
  };
}
