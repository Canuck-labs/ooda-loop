// About Us: the two co-creators, the co-author and the owner, each with a short blurb (the co-author's ruling, the owner approved, relayed by
// the co-author). The page is no longer one owner's: the contact, mission and support boxes are V6's, as the co-author wrote them.
import { h } from '../ui-kit/dom.js';

const CONTACT_EMAIL = 'kennynatelli@gmail.com';
const CONTACT_SUBJECT = 'OODA LOOP Feedback';
const VENMO_URL = 'https://www.venmo.com/u/Kenny-Natelli';

export default {
  id: 'about',
  title: 'About Us',
  mount(root) {
    root.append(
      h(
        'article',
        { class: 'about' },
        h('p', { class: 'back' }, h('a', { href: '#/' }, '← Home')),
        h('p', { class: 'eyebrow' }, 'About the project'),
        h('h1', {}, 'About Us'),
        h(
          'figure',
          { class: 'about-photo' },
          h('img', { src: 'media/about-photo.jpg', alt: 'CT-156 Harvard II formation flight', width: '1400', height: '595' }),
          h('figcaption', {}, 'Fly • Learn • Debrief • Improve'),
        ),
        h(
          'div',
          { class: 'about-intro' },
          h('p', {}, 'OODA LOOP is a set of tools to help aviators visualize complex problems, make informed decisions, and improve the learning and debriefing process.'),
          h('p', {}, 'These tools are built around a simple idea: make useful aviation concepts easier to see, understand, discuss, and learn from.'),
        ),
        h(
          'div',
          { class: 'about-boxes about-creators' },
          h(
            'section',
            { class: 'about-box' },
            h('p', { class: 'eyebrow' }, 'Co-creator'),
            h('h2', {}, 'Dad'),
            h('p', {}, "A U.S. Air Force exchange officer in Moose Jaw, Saskatchewan. Dad started the suite with the original debrief tool and builds the SOF weather dashboard."),
          ),
          h(
            'section',
            { class: 'about-box' },
            h('p', { class: 'eyebrow' }, 'Co-creator'),
            h('h2', {}, 'Patrick'),
            h('p', {}, 'A pilot and engineer. Patrick rebuilt the suite and builds the formation, fight and traffic simulators, based on the manuals and his own flying.'),
          ),
        ),
        h(
          'div',
          { class: 'about-boxes' },
          h(
            'section',
            { class: 'about-box' },
            h('h2', {}, 'Contact / feedback'),
            h('p', {}, 'Found a bug? Have an idea for a new tool? Think something could work better? Feedback is what makes the suite better.'),
            h('a', { class: 'button', href: `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(CONTACT_SUBJECT)}` }, `✉ ${CONTACT_EMAIL}`),
          ),
          h(
            'section',
            { class: 'about-box' },
            h('h2', {}, 'The mission'),
            h('p', {}, 'Build practical visualization and decision-support tools that help aviators learn faster, debrief better, and make more informed decisions.'),
          ),
          h(
            'section',
            { class: 'about-box' },
            h('h2', {}, 'Support the project'),
            h('p', {}, "If these tools have been useful and you'd like to support continued development, you can contribute to the project."),
            h('a', { class: 'button', href: VENMO_URL, target: '_blank', rel: 'noopener noreferrer' }, '♡ Support via Venmo'),
            h('p', { class: 'fine' }, 'Opens Venmo in a new tab or the Venmo app when supported.'),
          ),
        ),
        h('p', { class: 'fine about-ai' }, 'AI was leveraged to assist in the development of these tools.'),
        h('p', { class: 'fine' }, h('a', { href: 'third-party.txt' }, "Credits and licenses for other people's code and data")),
        h('p', { class: 'fine' }, 'OODA LOOP is an unofficial instructional aid developed by the creators in their personal capacity. It is not an official product, publication, or endorsement of the Royal Canadian Air Force (RCAF), the Department of National Defence (DND), the United States Air Force (USAF), 15 Wing Moose Jaw, or 2 CFFTS. It does not replace official flight manuals, orders, or standard operating procedures. Contains no classified, controlled goods, or proprietary defense data.'),
      ),
    );
  },
};
