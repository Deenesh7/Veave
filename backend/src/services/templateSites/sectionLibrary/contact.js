const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, EACH, MAP, withAttrs } = dsl;
const { EYEBROW, H2, LEAD, BTN, BTN_LIGHT, SEC, CARD, GRID, section, wrap, head } = b;

const FIELD = 'mt-1.5 w-full rounded-lg border border-black/15 bg-transparent px-4 py-3 text-sm outline-none transition focus:border-black/60';
const SUBMIT = '(event) => { event.preventDefault(); const form = event.currentTarget; form.reset(); const note = form.querySelector("[data-thanks]"); if (note) note.hidden = false; }';
const label = (text, input) => el('label', 'block text-sm font-medium', text, input);
/** The form: name, email, message and a button. It stays on the page (there is no mail service in a generated site): it thanks the visitor. */
const form = (classes = '') => withAttrs(el('form', `space-y-4 ${classes}`.trim(),
  el('div', 'grid gap-4 sm:grid-cols-2', label('Name', withAttrs(el('input', FIELD), { type: 'text', name: 'name', required: true, autoComplete: 'name' })), label('Email', withAttrs(el('input', FIELD), { type: 'email', name: 'email', required: true, autoComplete: 'email' }))),
  label('Message', withAttrs(el('textarea', `${FIELD} min-h-[8rem]`), { name: 'message', rows: '5', required: true })),
  V('cta1', 'button', BTN, { type: 'submit' }),
  withAttrs(el('p', 'text-sm opacity-70', 'Thank you. Your message is on its way.'), { 'data-thanks': true, hidden: true })), { 'data-contact-form': true }, { onSubmit: SUBMIT });
const info = (c = 'space-y-5') => el('dl', c, V('email', 'dd', 'text-lg font-medium'), V('phone', 'dd', 'text-lg font-medium'), V('address', 'dd', 'text-lg font-medium'), V('hours', 'dd', 'text-sm opacity-70'));
const line = (name, p, href) => el('div', '', el('dt', EYEBROW, name), href ? el('dd', 'mt-1', V(p, 'a', 'block text-lg font-medium', { href })) : V(p, 'dd', 'mt-1 block text-lg font-medium'));

module.exports = {
  id: 'contact', name: 'Contact', filters: ['Simple', 'Split', 'Form', 'Locations', 'Map'], ai: { pictures: false, text: true },
  templates: [
    { id: 'simple-form', name: 'Simple contact form', filters: ['Simple', 'Form'], desc: 'A centred heading with a clean three-field form.',
      node: section(SEC, wrap(el('div', 'mx-auto max-w-xl', head(true), form('mt-10')))) },
    { id: 'split-contact', name: 'Split contact section', filters: ['Split', 'Form'], desc: 'Contact details on the left, the form in a card on the right.',
      node: section(SEC, wrap(el('div', 'grid gap-10 md:grid-cols-2 md:gap-16', el('div', '', head(), el('dl', 'mt-10 space-y-6', line('Email', 'email', 'mailto:{email}'), line('Phone', 'phone', 'tel:{phoneHref}'), line('Visit', 'address'), line('Hours', 'hours'))), form('rounded-2xl p-6 ring-1 ring-black/10 md:p-8')))) },
    { id: 'info-map', name: 'Contact information with map', filters: ['Map', 'Split'], desc: 'Your details beside a map of where to find you.',
      node: section(SEC, wrap(el('div', 'grid items-stretch gap-10 md:grid-cols-2 md:gap-14', el('div', '', head(), el('dl', 'mt-10 space-y-6', line('Email', 'email', 'mailto:{email}'), line('Phone', 'phone', 'tel:{phoneHref}'), line('Address', 'address'), line('Hours', 'hours'))), MAP('h-full min-h-[18rem] rounded-2xl')))) },
    { id: 'office-locations', name: 'Multiple office locations', filters: ['Locations'], items: 3, fixed: true, desc: 'A card for each office or shop with its address and opening hours.',
      node: section(SEC, wrap(head(true), el('div', `mt-12 ${GRID('md:grid-cols-3')}`, EACH({}, el('div', CARD, F('title', 'h3', 'text-xl font-semibold'), F('text', 'p', 'mt-3 opacity-80'), F('sub', 'p', 'mt-2 text-sm opacity-60')))))) },
    { id: 'contact-cards', name: 'Contact cards', filters: ['Simple'], desc: 'Email, phone and address as three tidy cards.',
      node: section(SEC, wrap(head(true), el('div', `mt-12 ${GRID('md:grid-cols-3')} text-center`, el('div', CARD, el('p', EYEBROW, 'Email'), V('email', 'a', 'mt-3 block text-lg font-medium', { href: 'mailto:{email}' })), el('div', CARD, el('p', EYEBROW, 'Phone'), V('phone', 'a', 'mt-3 block text-lg font-medium', { href: 'tel:{phoneHref}' })), el('div', CARD, el('p', EYEBROW, 'Visit'), V('address', 'p', 'mt-3 text-lg font-medium'), V('hours', 'p', 'mt-1 text-sm opacity-60'))))) },
    { id: 'contact-cta', name: 'Full-width contact CTA', filters: ['Simple'], desc: 'A dark full-width band with one clear invitation to get in touch.',
      node: section('bg-neutral-900 py-16 text-center text-white md:py-24', wrap(el('div', 'mx-auto max-w-2xl', V('eyebrow', 'p', `${EYEBROW} mb-3 opacity-70`), V('heading', 'h2', H2), V('text', 'p', 'mt-5 text-lg leading-relaxed opacity-80'), V('cta1', 'a', `${BTN_LIGHT} mt-8`, { href: 'mailto:{email}' })))) }
  ]
};
