const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, IPIC, EACH, PIC, withAttrs } = dsl;
const { EYEBROW, H2, LEAD, BTN, SEC, CARD, GRID, SCROLL, SLIDE, section, wrap, head } = b;

const product = (media = 'aspect-square', classes = 'group flex flex-col') => el('div', classes, el('div', 'overflow-hidden rounded-xl bg-black/5', IPIC(`${media} w-full object-cover transition duration-500 group-hover:scale-105`)),
  el('div', 'mt-4 flex items-start justify-between gap-4', el('div', '', F('title', 'h3', 'text-lg font-semibold leading-snug'), F('sub', 'p', 'mt-1 text-sm opacity-60')), F('price', 'p', 'shrink-0 text-lg font-semibold')));
const grid = (cols, gap, card) => section(SEC, wrap(head(true), el('div', `mt-12 ${GRID(cols, gap)}`, EACH({}, card)), V('cta1', 'a', `${BTN} mt-12`, { href: '#contact' })));

module.exports = {
  id: 'products', name: 'Products', filters: ['Grid', 'Featured', 'Balanced', 'Carousel', 'Editorial'], ai: { pictures: true, text: true, keepsIdentity: true },
  templates: [
    { id: 'two-column', name: 'Two-column product grid', filters: ['Grid', 'Balanced'], items: 4, cardPics: true, desc: 'Large product pictures, two per row.',
      node: grid('sm:grid-cols-2', 'gap-10 md:gap-14', product('aspect-[4/3]')) },
    { id: 'three-column', name: 'Three-column product grid', filters: ['Grid', 'Balanced'], items: 6, cardPics: true, desc: 'Three per row with name, type and price.',
      node: grid('sm:grid-cols-2 lg:grid-cols-3', 'gap-8 md:gap-10', product()) },
    { id: 'four-column', name: 'Four-column product grid', filters: ['Grid'], items: 8, cardPics: true, desc: 'A compact catalogue, four to a row.',
      node: grid('sm:grid-cols-2 lg:grid-cols-4', 'gap-5 md:gap-6', product('aspect-[4/5]')) },
    { id: 'featured-product', name: 'Featured product', filters: ['Featured', 'Editorial'], items: 1, fixed: true, cardPics: true, desc: 'One product shown large with its description, price and a button.',
      node: section(SEC, wrap(el('div', 'grid items-center gap-10 md:grid-cols-2 md:gap-16', EACH({}, IPIC('aspect-square w-full rounded-3xl object-cover'), el('div', '', V('eyebrow', 'p', `${EYEBROW} mb-3`), F('title', 'h2', H2), F('price', 'p', 'mt-4 text-2xl font-semibold'), F('text', 'p', `${LEAD} mt-5`), V('cta1', 'a', `${BTN} mt-8`, { href: '#contact' })))))) },
    { id: 'carousel', name: 'Product carousel', filters: ['Carousel'], items: 6, cardPics: true, desc: 'Products in a swipeable row.',
      node: section(SEC, wrap(head(), el('div', `mt-12 ${SCROLL}`, EACH({}, product('aspect-square', `group flex flex-col ${SLIDE}`))))) },
    { id: 'product-details', name: 'Product details', filters: ['Featured', 'Balanced'], items: 1, fixed: true, cardPics: true, pics: 2, desc: 'A product page layout: pictures on the left, details, price and button on the right.',
      node: section(SEC, wrap(el('div', 'grid gap-10 md:grid-cols-2 md:gap-14', el('div', 'grid grid-cols-2 gap-3', EACH({}, IPIC('col-span-2 aspect-[4/3] w-full rounded-2xl object-cover')), PIC(0, 'aspect-square w-full rounded-xl object-cover'), PIC(1, 'aspect-square w-full rounded-xl object-cover')),
        el('div', '', EACH({}, F('sub', 'p', `${EYEBROW} mb-3`), F('title', 'h2', 'text-3xl font-semibold tracking-tight md:text-4xl'), F('price', 'p', 'mt-4 text-2xl font-semibold'), F('text', 'p', `${LEAD} mt-5`)), V('cta1', 'a', `${BTN} mt-8`, { href: '#contact' }))))) }
  ]
};
