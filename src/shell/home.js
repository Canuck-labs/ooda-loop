// Home screen: one card per module, plus About. Mounted by the host like a
// module, so its video watching stops when you leave it.
// Card videos load only when their card is on screen and motion is allowed
// (R15, #41). Info buttons sit as siblings of each card link inside .card-slot
// so there are no WCAG 4.1.2 nested interactives (TR-276). See specs/SPEC-shell.md.
import { h } from '../ui-kit/dom.js';
import { MODULES, isBuilt } from './registry.js';
import { TRAFFIC_VERSION } from '../modules/traffic/version.js';

// 'system' follows the computer's reduced-motion setting; 'full' and 'reduced' override it.
export function motionAllowed(setting, systemPrefersReduced) {
  if (setting === 'full') return true;
  if (setting === 'reduced') return false;
  return !systemPrefersReduced;
}

// The badge on a module card: 'Coming soon' until it is hooked in, then
// 'PROTOTYPE' until the combined sign-off (D135), else none.
export function cardBadge(entry) {
  if (!isBuilt(entry)) return 'Coming soon';
  return entry.prototype ? 'PROTOTYPE' : null;
}

function cardMedia(media) {
  const still = h('img', { class: 'card-still', src: media.still, alt: '', loading: 'lazy', decoding: 'async' });
  if (!media.webm) return { element: h('div', { class: 'card-media' }, still), video: null };
  const video = h('video', { class: 'card-video', muted: true, loop: true, playsinline: true, preload: 'none', 'aria-hidden': 'true', dataset: { webm: media.webm, ...(media.mp4 ? { mp4: media.mp4 } : {}) } });
  video.muted = true; // the attribute alone isn't enough for autoplay in some browsers
  return { element: h('div', { class: 'card-media' }, still, video), video };
}

function createInfoManager(listen) {
  const controllers = new Set();

  const closeAll = ({ except = null, focus = false } = {}) => {
    for (const ctrl of controllers) {
      if (ctrl === except || !ctrl.isOpen) continue;
      ctrl.setOpen(false, { focus });
    }
  };

  listen(document, 'pointerdown', (event) => {
    const target = /** @type {Node | null} */ (event.target);
    for (const ctrl of controllers) {
      if (ctrl.isOpen && !ctrl.wrapper.contains(target)) ctrl.setOpen(false, { focus: false });
    }
  });

  listen(document, 'keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (/** @type {Element | null} */ (event.target)?.closest?.('dialog[open]')) return;
    let closedAny = false;
    for (const ctrl of controllers) {
      if (!ctrl.isOpen) continue;
      ctrl.setOpen(false, { focus: true });
      closedAny = true;
    }
    if (closedAny) event.preventDefault();
  });

  return {
    register(ctrl) {
      controllers.add(ctrl);
    },
    toggle(ctrl) {
      const next = !ctrl.isOpen;
      if (next) closeAll({ except: ctrl, focus: false });
      ctrl.setOpen(next, { focus: false });
    },
  };
}

function cardInfo(entry, slotEl, infoManager) {
  if (!entry.details) return null;
  const popoverId = `card-info-${entry.id}`;
  let open = false;

  const closeBtn = /** @type {HTMLButtonElement} */ (
    h(
      'button',
      {
        type: 'button',
        class: 'info-popover-close',
        'aria-label': `Close ${entry.title} info`,
      },
      '×',
    )
  );

  const popover = h(
    'div',
    {
      class: 'card-info-popover',
      id: popoverId,
      role: 'region',
      'aria-label': `${entry.title} details`,
      hidden: true,
    },
    h(
      'div',
      { class: 'info-popover-header' },
      h('span', { class: 'info-popover-title' }, entry.title),
      closeBtn,
    ),
    h('p', { class: 'info-popover-summary' }, entry.details.summary),
    entry.details.capabilities?.length
      ? h(
          'ul',
          { class: 'info-popover-list' },
          entry.details.capabilities.map((cap) => h('li', {}, cap)),
        )
      : null,
  );

  const btn = /** @type {HTMLButtonElement} */ (
    h(
      'button',
      {
        type: 'button',
        class: 'card-info-btn',
        'aria-expanded': 'false',
        'aria-controls': popoverId,
        'aria-label': `Information and capabilities for ${entry.title}`,
        title: `Information & capabilities for ${entry.title}`,
      },
      'i',
    )
  );

  const wrapper = h('div', { class: 'card-info-wrapper' }, btn, popover);

  const ctrl = {
    wrapper,
    get isOpen() {
      return open;
    },
    setOpen(next, { focus = false } = {}) {
      open = Boolean(next);
      popover.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      slotEl.classList.toggle('is-info-open', open);
      if (!open && focus) btn.focus({ preventScroll: true });
    },
  };

  btn.addEventListener('click', () => infoManager.toggle(ctrl));
  closeBtn.addEventListener('click', () => ctrl.setOpen(false, { focus: true }));
  infoManager.register(ctrl);
  return wrapper;
}

function moduleCard(entry, infoManager) {
  const { element: media, video } = cardMedia(entry.media);
  const badge = cardBadge(entry);
  const text = h(
    'span',
    { class: 'card-text' },
    h('span', { class: 'eyebrow' }, entry.eyebrow),
    h('span', { class: 'card-title' }, entry.title),
    h('span', { class: 'card-blurb' }, entry.blurb),
    badge ? h('span', { class: badge === 'PROTOTYPE' ? 'badge badge-prototype' : 'badge' }, badge) : null,
  );
  const card = isBuilt(entry)
    ? h('a', { class: 'card', href: `#/${entry.id}`, dataset: { module: entry.id } }, media, text)
    : h('div', { class: 'card is-planned', dataset: { module: entry.id } }, media, text);
  const slot = h('div', { class: 'card-slot' }, card);
  const info = cardInfo(entry, slot, infoManager);
  if (info) slot.appendChild(info);
  return { element: slot, video };
}

function aboutCard(infoManager) {
  const { element: media } = cardMedia({ still: 'media/cards/about.jpg' });
  const text = h(
    'span',
    { class: 'card-text' },
    h('span', { class: 'eyebrow' }, 'About the project'),
    h('span', { class: 'card-title' }, 'About Us'),
    h('span', { class: 'card-blurb' }, 'The co-creators, and why these tools exist'),
  );
  const card = h('a', { class: 'card card-about', href: '#/about', dataset: { module: 'about' } }, media, text);
  const slot = h('div', { class: 'card-slot' }, card);
  const info = cardInfo(
    {
      id: 'about',
      title: 'About OODA LOOP',
      details: {
        summary: 'Who makes these tools, and why.',
        capabilities: [
          'The two co-creators, Dad and Patrick',
          'What the tools are for, and what they are not',
          'How to send feedback or support the project',
        ],
      },
    },
    slot,
    infoManager,
  );
  if (info) slot.appendChild(info);
  return slot;
}

function loadVideo(video) {
  if (video.dataset.loaded) return;
  video.dataset.loaded = 'true';
  video.append(h('source', { src: video.dataset.webm, type: 'video/webm' }));
  if (video.dataset.mp4) video.append(h('source', { src: video.dataset.mp4, type: 'video/mp4' })); // a card may have only the WebM (Model Showcase)
  video.load();
}

export default {
  id: 'home',
  title: 'Home',
  mount(root, app) {
    const infoManager = createInfoManager(app.listen);
    const cards = MODULES.map((entry) => moduleCard(entry, infoManager));
    root.append(
      h(
        'section',
        { class: 'home' },
        h(
          'div',
          { class: 'hero' },
          h('p', { class: 'eyebrow' }, 'Aviators webtool suite'),
          h('h1', {}, 'OODA LOOP ', h('span', { class: 'version-badge' }, TRAFFIC_VERSION)),
          h('p', { class: 'lede' }, 'Debrief, formation, BFM, traffic and SOF tools for T-6 flying training. Open one below.'),
        ),
        h('p', { class: 'notice' }, h('strong', {}, 'For training and discussion only. '), 'Not for flight planning or real flying. The orders, manuals and weather services in force always come first.'),
        // Out until a pilot has flown them (the owner's ruling); then take the line off here and in the README.
        h('p', { class: 'notice' }, h('strong', {}, 'Not yet flown by a pilot: '), 'the new T-6 performance numbers, the Traffic fixes and the Formation 4-ship. So far only checked by computer.'),
        h('div', { class: 'card-grid' }, cards.map((c) => c.element), aboutCard(infoManager)),
      ),
    );

    const videos = cards.map((c) => c.video).filter(Boolean);
    const visible = new Set();
    const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    // Card videos aren't kept for offline use, so offline the stills stay up.
    const online = () => globalThis.navigator?.onLine !== false;
    const allowed = () => online() && motionAllowed(app.settings.get().motion, reduced?.matches ?? false);

    const update = () => {
      for (const video of videos) {
        if (visible.has(video) && allowed()) {
          loadVideo(video);
          video.play()?.catch(() => {}); // a refused autoplay just leaves the still showing
          video.classList.add('is-playing');
        } else {
          video.pause();
          video.classList.remove('is-playing');
        }
      }
    };

    let observer = null;
    if ('IntersectionObserver' in globalThis) {
      observer = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (e.isIntersecting) visible.add(e.target);
          else visible.delete(e.target);
        }
        update();
      });
      for (const video of videos) observer.observe(video);
    }
    app.settings.subscribe(update);
    if (reduced) app.listen(reduced, 'change', update);
    app.listen(globalThis, 'online', update);
    app.listen(globalThis, 'offline', update);

    return () => {
      observer?.disconnect();
      for (const video of videos) video.pause();
    };
  },
};
