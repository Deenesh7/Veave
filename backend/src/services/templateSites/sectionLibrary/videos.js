const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, IVID, VID, EACH } = dsl;
const { EYEBROW, H2, LEAD, BTN, SEC, GRID, SCROLL, SLIDE, section, wrap, head } = b;

const clip = (classes = '') => el('div', classes, IVID('rounded-xl'), F('title', 'h3', 'mt-4 text-lg font-semibold'), F('text', 'p', 'mt-1 text-sm opacity-70'));
const grid = (cols, gap, card) => section(SEC, wrap(head(true), el('div', `mt-12 ${GRID(cols, gap)}`, EACH({}, card))));

module.exports = {
  id: 'videos', name: 'Videos', filters: ['Gallery', 'Grid', 'Feature', 'Flowing', 'Slideshow'], ai: { pictures: false, text: true, keepsVideos: true },
  templates: [
    { id: 'video-grid', name: 'Video grid', filters: ['Gallery', 'Grid'], items: 6, cardVideos: true, desc: 'Six videos in a tidy grid with a title under each.', node: grid('sm:grid-cols-2 lg:grid-cols-3', 'gap-6 md:gap-8', clip()) },
    { id: 'two-column', name: 'Two-column video', filters: ['Grid'], items: 4, cardVideos: true, desc: 'Larger videos, two per row.', node: grid('md:grid-cols-2', 'gap-8 md:gap-10', clip()) },
    { id: 'three-column', name: 'Three-column video', filters: ['Grid', 'Gallery'], items: 3, cardVideos: true, desc: 'Three videos in one row.', node: grid('md:grid-cols-3', 'gap-6 md:gap-8', clip()) },
    { id: 'featured-video', name: 'Featured video', filters: ['Feature'], items: 4, cardVideos: true, desc: 'One large video with its story, and the others in a row below.',
      node: section(SEC, wrap(head(), el('div', 'mt-12 grid items-center gap-8 md:grid-cols-[3fr_2fr] md:gap-12', EACH({ from: 0, to: 1 }, IVID('rounded-2xl'), el('div', '', F('title', 'h3', 'text-2xl font-semibold md:text-4xl'), F('text', 'p', `${LEAD} mt-4`)))),
        el('div', `mt-10 ${GRID('md:grid-cols-3', 'gap-6')}`, EACH({ from: 1 }, clip())))) },
    { id: 'carousel', name: 'Video carousel', filters: ['Slideshow'], items: 6, cardVideos: true, desc: 'Videos in a swipeable row.',
      node: section(SEC, wrap(head(), el('div', `mt-12 ${SCROLL}`, EACH({}, clip(SLIDE))))) },
    { id: 'full-width', name: 'Full-width video', filters: ['Feature', 'Slideshow'], items: 1, fixed: true, cardVideos: true, desc: 'One video across the whole page width, with a caption.',
      node: section('bg-neutral-950 py-12 text-white md:py-20', wrap(EACH({}, IVID('rounded-2xl'), el('div', 'mt-8 md:flex md:items-end md:justify-between md:gap-10', F('title', 'h2', 'text-3xl font-semibold tracking-tight md:text-5xl'), F('text', 'p', 'mt-3 max-w-md opacity-75 md:mt-0'))))) },
    { id: 'editorial', name: 'Editorial video layout', filters: ['Flowing', 'Gallery'], items: 3, fixed: true, cardVideos: true, desc: 'Big videos with large titles, the video side alternating.',
      node: section(SEC, wrap(head(), el('div', 'mt-14 space-y-14 md:space-y-20', EACH({}, el('div', 'grid items-center gap-6 md:grid-cols-12 md:gap-12 md:even:[&>div:first-child]:order-2', el('div', 'md:col-span-7', IVID('rounded-lg')), el('div', 'md:col-span-5', F('title', 'h3', 'font-serif text-3xl leading-tight md:text-5xl'), F('text', 'p', `${LEAD} mt-5`))))))) }
  ]
};
