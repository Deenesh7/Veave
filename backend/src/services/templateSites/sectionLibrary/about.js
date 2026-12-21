const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, PIC, EACH, withAttrs } = dsl;
const { EYEBROW, H2, LEAD, BTN, BTN_LIGHT, SEC, CARD, GRID, section, wrap, head } = b;

module.exports = {
  id: 'about', name: 'About', filters: ['Story', 'Mission', 'Image & Text', 'Timeline', 'Editorial'], ai: { pictures: true, text: true },
  templates: [
    { id: 'company-story', name: 'Company story', filters: ['Story'], pics: 1, desc: 'Your story in two paragraphs next to one picture.',
      node: section(SEC, wrap(el('div', 'grid items-center gap-10 md:grid-cols-2 md:gap-16', el('div', '', V('eyebrow', 'p', `${EYEBROW} mb-3`), V('heading', 'h2', H2), V('text', 'p', `${LEAD} mt-5`), V('text2', 'p', `${LEAD} mt-4`), V('cta1', 'a', `${BTN} mt-8`, { href: '#team' })), PIC(0, 'aspect-[4/3] w-full rounded-2xl object-cover')))) },
    { id: 'mission-vision', name: 'Mission and vision', filters: ['Mission'], items: 2, fixed: true, desc: 'A heading and two side-by-side cards for your mission and your vision.',
      node: section(SEC, wrap(head(true), el('div', 'mt-12 grid gap-6 md:grid-cols-2 md:gap-8', EACH({}, el('div', 'rounded-3xl bg-black/[0.04] p-8 md:p-10', F('kicker', 'p', EYEBROW), F('title', 'h3', 'mt-3 text-2xl font-semibold md:text-3xl'), F('text', 'p', `${LEAD} mt-4`)))))) },
    { id: 'history-timeline', name: 'History timeline', filters: ['Timeline'], items: 5, fixed: true, desc: 'Milestones down a vertical line, newest last.',
      node: section(SEC, wrap(head(), el('ol', 'mt-12 space-y-10 border-l border-black/15 pl-8 md:ml-4 md:mt-16', EACH({}, el('li', 'relative', el('span', 'absolute -left-[2.45rem] top-1.5 h-3 w-3 rounded-full bg-neutral-900 ring-4 ring-white', ''), F('kicker', 'p', EYEBROW), F('title', 'h3', 'mt-1 text-xl font-semibold md:text-2xl'), F('text', 'p', 'mt-2 max-w-xl opacity-75')))))) },
    { id: 'image-and-text', name: 'Image and text', filters: ['Image & Text'], pics: 1, desc: 'The picture on the left, a short text and a button on the right.',
      node: section(SEC, wrap(el('div', 'grid items-center gap-10 md:grid-cols-[5fr_6fr] md:gap-16', PIC(0, 'aspect-[4/5] w-full rounded-2xl object-cover'), el('div', '', V('eyebrow', 'p', `${EYEBROW} mb-3`), V('heading', 'h2', H2), V('text', 'p', `${LEAD} mt-5`), V('cta1', 'a', `${BTN} mt-8`, { href: '#contact' }))))) },
    { id: 'company-statistics', name: 'Company statistics', filters: ['Story'], items: 4, fixed: true, desc: 'A dark band with your story and four numbers that back it up.',
      node: section('bg-neutral-900 py-16 text-white md:py-24', wrap(el('div', 'grid gap-10 md:grid-cols-2 md:items-center', el('div', '', V('eyebrow', 'p', `${EYEBROW} mb-3 opacity-70`), V('heading', 'h2', H2), V('text', 'p', 'mt-5 text-lg leading-relaxed opacity-80')),
        el('dl', 'grid grid-cols-2 gap-8', EACH({}, el('div', 'border-t border-white/20 pt-5', F('stat', 'dt', 'text-4xl font-semibold tracking-tight md:text-5xl'), F('statLabel', 'dd', 'mt-2 text-sm opacity-70'))))))) },
    { id: 'values', name: 'Values and principles', filters: ['Mission'], items: 6, fixed: true, desc: 'Six numbered principles in a three-column grid.',
      node: section(SEC, wrap(head(true), el('div', `mt-12 ${GRID('sm:grid-cols-2 lg:grid-cols-3')}`, EACH({}, el('div', CARD, F('kicker', 'p', 'text-sm font-semibold opacity-50'), F('title', 'h3', 'mt-3 text-xl font-semibold'), F('text', 'p', 'mt-2 text-sm leading-relaxed opacity-75')))))) },
    { id: 'editorial-intro', name: 'Editorial introduction', filters: ['Editorial', 'Story'], pics: 2, desc: 'A magazine-style opening: large heading, two columns of text and two pictures.',
      node: section(SEC, wrap(V('eyebrow', 'p', `${EYEBROW} mb-5`), V('heading', 'h2', 'max-w-4xl font-serif text-4xl font-medium leading-[1.1] tracking-tight md:text-7xl'),
        el('div', 'mt-12 grid gap-8 md:grid-cols-12 md:gap-12', el('div', 'md:col-span-5', V('text', 'p', LEAD), V('text2', 'p', `${LEAD} mt-5`)), el('div', 'grid grid-cols-2 gap-4 md:col-span-7', PIC(0, 'aspect-[3/4] w-full rounded-lg object-cover'), PIC(1, 'mt-10 aspect-[3/4] w-full rounded-lg object-cover'))))) }
  ]
};
