const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, IPIC, EACH } = dsl;
const { EYEBROW, H2, SEC, CARD, GRID, SCROLL, SLIDE, section, wrap, head } = b;

const by = (pic = false) => el('div', 'mt-6 flex items-center gap-3', pic ? IPIC('h-12 w-12 shrink-0 rounded-full object-cover') : null, el('div', '', F('title', 'p', 'text-sm font-semibold'), F('sub', 'p', 'text-xs opacity-60')));
const card = (pic = false, classes = '') => el('figure', `${CARD} flex h-full flex-col justify-between ${classes}`.trim(), F('quote', 'blockquote', 'text-base leading-relaxed md:text-lg'), by(pic));
const grid = (cols, gap, node) => section(SEC, wrap(head(true), el('div', `mt-12 ${GRID(cols, gap)}`, EACH({}, node))));

module.exports = {
  id: 'testimonials', name: 'Testimonials', filters: ['Cards', 'Quotes', 'Balanced', 'Feature', 'Carousel'], ai: { pictures: true, text: true, keepsIdentity: true },
  templates: [
    { id: 'two-column-cards', name: 'Two-column cards', filters: ['Cards', 'Balanced'], items: 4, desc: 'Roomy quote cards, two per row.', node: grid('md:grid-cols-2', 'gap-6 md:gap-8', card(false, 'md:p-8')) },
    { id: 'three-column-cards', name: 'Three-column cards', filters: ['Cards', 'Balanced'], items: 6, desc: 'Three quote cards per row.', node: grid('md:grid-cols-2 lg:grid-cols-3', 'gap-6', card()) },
    { id: 'featured-quotation', name: 'Featured quotation', filters: ['Feature', 'Quotes'], items: 1, fixed: true, desc: 'One large quotation, centred, with the person underneath.',
      node: section(SEC, wrap(el('div', 'mx-auto max-w-3xl text-center', V('eyebrow', 'p', `${EYEBROW} mb-6`), EACH({}, el('figure', '', F('quote', 'blockquote', 'font-serif text-2xl leading-snug md:text-4xl'), el('figcaption', 'mt-8 flex flex-col items-center gap-1', IPIC('mb-2 h-14 w-14 rounded-full object-cover'), F('title', 'p', 'text-sm font-semibold'), F('sub', 'p', 'text-xs opacity-60'))))))) },
    { id: 'customer-photos', name: 'Customer image testimonials', filters: ['Cards', 'Quotes'], items: 3, fixed: true, cardPics: true, desc: 'Each quote comes with the customer\'s portrait.',
      node: grid('md:grid-cols-3', 'gap-8', el('figure', 'text-center', IPIC('mx-auto aspect-square w-28 rounded-full object-cover'), F('quote', 'blockquote', 'mt-6 text-base leading-relaxed'), el('figcaption', 'mt-4', F('title', 'p', 'text-sm font-semibold'), F('sub', 'p', 'text-xs opacity-60')))) },
    { id: 'carousel', name: 'Testimonial carousel', filters: ['Carousel'], items: 6, cardPics: true, desc: 'Quotes in a swipeable row.',
      node: section(SEC, wrap(head(), el('div', `mt-12 ${SCROLL}`, EACH({}, card(true, SLIDE))))) },
    { id: 'full-width-quote', name: 'Full-width quotation', filters: ['Feature', 'Quotes'], items: 1, fixed: true, desc: 'A dark full-width band with one big quote.',
      node: section('bg-neutral-900 py-20 text-white md:py-32', wrap(el('div', 'mx-auto max-w-4xl', EACH({}, el('figure', '', el('span', 'block font-serif text-7xl leading-none opacity-30', '\u201C'), F('quote', 'blockquote', 'font-serif text-3xl leading-snug md:text-5xl'), el('figcaption', 'mt-10 flex items-center gap-4', IPIC('h-14 w-14 rounded-full object-cover'), el('div', '', F('title', 'p', 'font-semibold'), F('sub', 'p', 'text-sm opacity-60')))))))) }
  ]
};
