const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, IPIC, EACH, withAttrs } = dsl;
const { EYEBROW, H2, LEAD, BTN, BTN_LINE, SEC, CARD, GRID, section, wrap, head } = b;

const card = (extra = '') => el('div', `${CARD} ${extra}`.trim(), F('kicker', 'p', 'text-sm font-semibold opacity-40'), F('title', 'h3', 'mt-3 text-xl font-semibold'), F('text', 'p', 'mt-3 text-sm leading-relaxed opacity-75'), F('cta', 'p', 'mt-5 text-sm font-semibold underline underline-offset-4'));
const grid = (cols, gap, node) => section(SEC, wrap(head(true), el('div', `mt-12 ${GRID(cols, gap)}`, EACH({}, node))));

module.exports = {
  id: 'services', name: 'Services', filters: ['Grid', 'Balanced', 'Feature', 'List', 'Editorial'], ai: { pictures: true, text: true },
  templates: [
    { id: 'two-column', name: 'Two-column service cards', filters: ['Grid', 'Balanced'], items: 4, desc: 'Roomy cards, two per row.', node: grid('sm:grid-cols-2', 'gap-6 md:gap-8', card('md:p-8')) },
    { id: 'three-column', name: 'Three-column service cards', filters: ['Grid', 'Balanced'], items: 6, desc: 'Three cards per row: a balanced default.', node: grid('sm:grid-cols-2 lg:grid-cols-3', 'gap-6 md:gap-8', card()) },
    { id: 'four-column', name: 'Four-column service cards', filters: ['Grid'], items: 8, desc: 'Compact cards, four per row.', node: grid('sm:grid-cols-2 lg:grid-cols-4', 'gap-4 md:gap-5', el('div', CARD, F('title', 'h3', 'text-lg font-semibold'), F('text', 'p', 'mt-2 text-sm leading-relaxed opacity-75'))) },
    { id: 'service-list', name: 'Service list', filters: ['List', 'Editorial'], items: 5, desc: 'One service per line with a number, a short text and a link.',
      node: section(SEC, wrap(head(), el('div', 'mt-12 divide-y divide-black/10 border-y border-black/10', EACH({}, el('div', 'grid items-baseline gap-3 py-8 md:grid-cols-[4rem_1fr_2fr_auto] md:gap-8', F('kicker', 'p', 'text-sm font-semibold opacity-40'), F('title', 'h3', 'text-xl font-semibold md:text-2xl'), F('text', 'p', 'leading-relaxed opacity-75'), F('cta', 'p', 'text-sm font-semibold underline underline-offset-4')))))) },
    { id: 'featured-service', name: 'Featured service', filters: ['Feature'], items: 4, cardPics: true, desc: 'The main service large with its picture; the others as small cards.',
      node: section(SEC, wrap(head(), el('div', 'mt-12 grid items-center gap-8 md:grid-cols-2 md:gap-14', EACH({ from: 0, to: 1 }, IPIC('aspect-[4/3] w-full rounded-3xl object-cover'), el('div', '', F('title', 'h3', 'text-3xl font-semibold md:text-4xl'), F('text', 'p', `${LEAD} mt-5`), F('cta', 'p', 'mt-6 text-sm font-semibold underline underline-offset-4')))),
        el('div', `mt-10 ${GRID('md:grid-cols-3', 'gap-6')}`, EACH({ from: 1 }, card())))) },
    { id: 'pricing', name: 'Service pricing', filters: ['Balanced', 'Feature'], items: 3, fixed: true, desc: 'Three plans or packages with a price, a description and a button.',
      node: section(SEC, wrap(head(true), el('div', `mt-12 ${GRID('md:grid-cols-3', 'gap-6')}`, EACH({}, el('div', `${CARD} flex flex-col p-8 [&:nth-child(2)]:bg-neutral-900 [&:nth-child(2)]:text-white`, F('title', 'h3', 'text-lg font-semibold'), F('price', 'p', 'mt-4 text-3xl font-semibold tracking-tight'), F('text', 'p', 'mt-4 flex-1 text-sm leading-relaxed opacity-80'), withAttrs(el('a', 'mt-8 inline-flex items-center justify-center rounded-full px-5 py-3 text-sm font-semibold ring-1 ring-current transition hover:bg-black/5', 'Choose this'), { href: '#contact' })))))) },
    { id: 'image-services', name: 'Image-based services', filters: ['Feature', 'Grid'], items: 3, fixed: true, cardPics: true, desc: 'Each service leads with a large picture.',
      node: section(SEC, wrap(head(true), el('div', `mt-12 ${GRID('md:grid-cols-3', 'gap-8')}`, EACH({}, el('div', 'group', el('div', 'overflow-hidden rounded-2xl', IPIC('aspect-[4/3] w-full object-cover transition duration-500 group-hover:scale-105')), F('title', 'h3', 'mt-5 text-xl font-semibold'), F('text', 'p', 'mt-2 text-sm leading-relaxed opacity-75'), F('cta', 'p', 'mt-3 text-sm font-semibold underline underline-offset-4')))))) }
  ]
};
