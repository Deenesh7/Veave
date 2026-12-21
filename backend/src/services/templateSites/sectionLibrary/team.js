const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, IPIC, EACH } = dsl;
const { EYEBROW, SEC, GRID, SCROLL, SLIDE, section, wrap, head } = b;

const person = (media = 'aspect-[4/5] w-full rounded-xl object-cover object-top', body = 'mt-4', classes = 'flex flex-col') => el('div', classes, IPIC(media), el('div', body, F('title', 'h3', 'text-xl font-semibold leading-snug'), F('sub', 'p', 'mt-1 text-sm font-medium uppercase tracking-wide opacity-60'), F('text', 'p', 'mt-3 text-sm leading-relaxed opacity-75')));
const grid = (cols, gap, card) => section(SEC, wrap(head(true), el('div', `mt-12 ${GRID(cols, gap)}`, EACH({}, card))));

module.exports = {
  id: 'team', name: 'Team', filters: ['Grid', 'Balanced', 'Feature', 'Flowing', 'Carousel'], ai: { pictures: true, text: true, keepsIdentity: true },
  templates: [
    { id: 'two-column', name: 'Two-column team', filters: ['Grid', 'Balanced'], items: 4, cardPics: true, desc: 'Two large portraits per row with their details underneath.',
      node: grid('sm:grid-cols-2', 'gap-10 md:gap-14', person('aspect-[4/5] w-full rounded-2xl object-cover object-top')) },
    { id: 'three-column', name: 'Three-column team', filters: ['Grid', 'Balanced'], items: 6, cardPics: true, desc: 'Three portraits per row. A balanced default for most teams.',
      node: grid('sm:grid-cols-2 lg:grid-cols-3', 'gap-8 md:gap-10', person()) },
    { id: 'four-column', name: 'Four-column team', filters: ['Grid'], items: 8, cardPics: true, desc: 'Four compact portraits per row. Best for larger teams.',
      node: grid('sm:grid-cols-2 lg:grid-cols-4', 'gap-5 md:gap-6', el('div', 'flex flex-col', IPIC('aspect-[3/4] w-full rounded-lg object-cover object-top'), F('title', 'h3', 'mt-3 text-lg font-semibold leading-snug'), F('sub', 'p', 'mt-0.5 text-sm opacity-60'))) },
    { id: 'leadership', name: 'Leadership profiles', filters: ['Feature', 'Balanced'], items: 3, fixed: true, cardPics: true, desc: 'One row per leader: a portrait on the left, name, role and biography on the right.',
      node: section(SEC, wrap(head(), el('div', 'mt-12 space-y-12 md:space-y-16', EACH({}, el('div', 'grid items-center gap-6 md:grid-cols-[2fr_3fr] md:gap-12', IPIC('aspect-[4/3] w-full rounded-2xl object-cover object-top'), el('div', '', F('title', 'h3', 'text-2xl font-semibold md:text-3xl'), F('sub', 'p', 'mt-1 text-sm font-medium uppercase tracking-wide opacity-60'), F('text', 'p', 'mt-4 text-base leading-relaxed opacity-80'))))))) },
    { id: 'carousel', name: 'Team carousel', filters: ['Carousel'], items: 6, cardPics: true, desc: 'A swipeable row of profiles.',
      node: section(SEC, wrap(head(), el('div', `mt-12 ${SCROLL}`, EACH({}, person('aspect-[4/5] w-full rounded-xl object-cover object-top', 'mt-4', `flex flex-col ${SLIDE}`))))) },
    { id: 'masonry', name: 'Masonry profiles', filters: ['Flowing'], items: 6, cardPics: true, desc: 'Portraits of different heights flow into columns, like a pinboard.',
      node: section(SEC, wrap(head(true), el('div', 'mt-12 columns-1 gap-6 sm:columns-2 lg:columns-3', EACH({}, el('div', 'mb-6 break-inside-avoid [&:nth-child(3n+2)>img]:aspect-square [&:nth-child(3n)>img]:aspect-[3/4]', IPIC('aspect-[4/5] w-full rounded-xl object-cover object-top'), el('div', 'mt-3', F('title', 'h3', 'text-lg font-semibold'), F('sub', 'p', 'text-sm opacity-60'))))))) },
    { id: 'featured-member', name: 'Featured team member', filters: ['Feature'], items: 4, cardPics: true, desc: 'The first person is shown large; the others follow in a row.',
      node: section(SEC, wrap(head(), el('div', 'mt-12 grid items-center gap-8 md:grid-cols-2 md:gap-14', EACH({ from: 0, to: 1 }, IPIC('aspect-[5/4] w-full rounded-2xl object-cover object-top'), el('div', '', F('title', 'h3', 'text-3xl font-semibold md:text-5xl'), F('sub', 'p', 'mt-2 text-sm font-medium uppercase tracking-wide opacity-60'), F('text', 'p', 'mt-5 text-lg leading-relaxed opacity-80')))),
        el('div', `mt-12 ${GRID('sm:grid-cols-3', 'gap-6')}`, EACH({ from: 1 }, person('aspect-[4/5] w-full rounded-xl object-cover object-top'))))) }
  ]
};
