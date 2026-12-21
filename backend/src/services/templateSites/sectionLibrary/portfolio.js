const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, IPIC, EACH } = dsl;
const { EYEBROW, H2, LEAD, BTN, SEC, GRID, SCROLL, SLIDE, section, wrap, head } = b;

const project = (media = 'aspect-[4/3]', classes = 'group block') => el('div', classes, el('div', 'overflow-hidden rounded-xl bg-black/5', IPIC(`${media} w-full object-cover transition duration-500 group-hover:scale-105`)), el('div', 'mt-4', F('title', 'h3', 'text-lg font-semibold'), F('sub', 'p', 'mt-1 text-sm opacity-60')));
const big = () => el('div', 'group', el('div', 'overflow-hidden rounded-2xl bg-black/5', IPIC('aspect-[16/9] w-full object-cover transition duration-500 group-hover:scale-105')),
  el('div', 'mt-5 md:flex md:items-end md:justify-between md:gap-10', el('div', '', F('title', 'h3', 'text-2xl font-semibold md:text-4xl'), F('sub', 'p', 'mt-1 text-sm opacity-60')), F('text', 'p', 'mt-3 max-w-md opacity-75 md:mt-0')));
const grid = (cols, gap, card) => section(SEC, wrap(head(true), el('div', `mt-12 ${GRID(cols, gap)}`, EACH({}, card)), V('cta1', 'a', `${BTN} mt-12`, { href: '#contact' })));

module.exports = {
  id: 'portfolio', name: 'Portfolio', filters: ['Grid', 'Masonry', 'Feature', 'Editorial', 'Carousel'], ai: { pictures: true, text: true, keepsIdentity: true },
  templates: [
    { id: 'two-column', name: 'Two-column portfolio', filters: ['Grid'], items: 4, cardPics: true, desc: 'Large project pictures, two per row.', node: grid('sm:grid-cols-2', 'gap-8 md:gap-12', project('aspect-[4/3]')) },
    { id: 'three-column', name: 'Three-column portfolio', filters: ['Grid'], items: 6, cardPics: true, desc: 'Three projects per row.', node: grid('sm:grid-cols-2 lg:grid-cols-3', 'gap-6 md:gap-8', project()) },
    { id: 'four-column', name: 'Four-column portfolio', filters: ['Grid'], items: 8, cardPics: true, desc: 'A dense wall of projects, four per row.', node: grid('sm:grid-cols-2 lg:grid-cols-4', 'gap-4 md:gap-5', project('aspect-square')) },
    { id: 'masonry', name: 'Masonry portfolio', filters: ['Masonry'], items: 8, cardPics: true, desc: 'Pictures of different heights flow into columns.',
      node: section(SEC, wrap(head(true), el('div', 'mt-12 columns-1 gap-5 sm:columns-2 lg:columns-3', EACH({}, el('div', 'group mb-5 break-inside-avoid [&:nth-child(3n+1)>div>img]:aspect-[4/5] [&:nth-child(3n+2)>div>img]:aspect-square [&:nth-child(3n)>div>img]:aspect-[4/3]', el('div', 'overflow-hidden rounded-xl bg-black/5', IPIC('w-full object-cover transition duration-500 group-hover:scale-105')), F('title', 'h3', 'mt-3 text-base font-semibold'), F('sub', 'p', 'text-sm opacity-60')))))) },
    { id: 'featured-project', name: 'Featured project', filters: ['Feature'], items: 4, cardPics: true, desc: 'One project shown very large, the rest in a row beneath.',
      node: section(SEC, wrap(head(), el('div', 'mt-12', EACH({ from: 0, to: 1 }, big())), el('div', `mt-12 ${GRID('md:grid-cols-3', 'gap-6')}`, EACH({ from: 1 }, project('aspect-[4/3]'))))) },
    { id: 'carousel', name: 'Project carousel', filters: ['Carousel'], items: 6, cardPics: true, desc: 'Projects in a swipeable row.', node: section(SEC, wrap(head(), el('div', `mt-12 ${SCROLL}`, EACH({}, project('aspect-[4/3]', `group block ${SLIDE}`))))) },
    { id: 'editorial', name: 'Editorial portfolio', filters: ['Editorial'], items: 3, fixed: true, cardPics: true, desc: 'Big picture, big title, and the side alternating from project to project.',
      node: section(SEC, wrap(head(), el('div', 'mt-14 space-y-16 md:space-y-24', EACH({}, el('div', 'grid items-center gap-6 md:grid-cols-12 md:gap-12 md:even:[&>div:first-child]:order-2', el('div', 'md:col-span-7', IPIC('aspect-[4/3] w-full rounded-lg object-cover')), el('div', 'md:col-span-5', F('sub', 'p', EYEBROW), F('title', 'h3', 'mt-3 font-serif text-3xl leading-tight md:text-5xl'), F('text', 'p', `${LEAD} mt-5`))))))) }
  ]
};
