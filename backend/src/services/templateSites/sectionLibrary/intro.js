const b = require('./blocks');
const { el, V, PIC, VID, EACH, F } = { ...b, ...require('./dsl') };
const { WRAP, EYEBROW, H2, LEAD, BTN, BTN_LIGHT, BTN_LINE, BTN_LINE_LIGHT, section, wrap, buttons } = b;
const dsl = require('./dsl');

const stats = (c, tone = '') => el('dl', c, EACH({}, el('div', '', dsl.F('stat', 'dt', `text-3xl font-semibold tracking-tight md:text-4xl ${tone}`), dsl.F('statLabel', 'dd', 'mt-1 text-sm opacity-70'))));

module.exports = {
  id: 'intro', name: 'Intro', filters: ['Centered', 'Split', 'Full Width', 'Editorial', 'Minimal'], ai: { pictures: true, text: true },
  templates: [
    { id: 'centered-cta', name: 'Centered hero with CTA', filters: ['Centered'], desc: 'A centred headline, a short introduction and two buttons. A confident, simple opening.',
      node: section('py-24 text-center md:py-36', wrap(el('div', 'mx-auto max-w-3xl', V('eyebrow', 'p', `${EYEBROW} mb-4`), V('heading', 'h1', 'text-4xl font-semibold leading-tight tracking-tight md:text-7xl'), V('text', 'p', `${LEAD} mx-auto mt-6 max-w-2xl`), buttons(true)))) },
    { id: 'split-image-text', name: 'Split image and text', filters: ['Split'], pics: 1, desc: 'Text on the left, a large picture on the right. Works for almost any site.',
      node: section('py-16 md:py-24', wrap(el('div', 'grid items-center gap-10 md:grid-cols-2 md:gap-16', el('div', '', V('eyebrow', 'p', `${EYEBROW} mb-4`), V('heading', 'h1', 'text-4xl font-semibold leading-tight tracking-tight md:text-6xl'), V('text', 'p', `${LEAD} mt-6`), buttons()), PIC(0, 'aspect-[4/5] w-full rounded-3xl object-cover md:aspect-square')))) },
    { id: 'full-background', name: 'Full-width background hero', filters: ['Full Width'], pics: 1, desc: 'A full-bleed picture with the headline over it. Strong and photographic.',
      node: section('relative isolate flex min-h-[70vh] items-center overflow-hidden bg-neutral-900 py-24 text-white', PIC(0, 'absolute inset-0 -z-10 h-full w-full object-cover opacity-60'), wrap(el('div', 'max-w-3xl', V('eyebrow', 'p', `${EYEBROW} mb-4 opacity-80`), V('heading', 'h1', 'text-4xl font-semibold leading-tight tracking-tight md:text-7xl'), V('text', 'p', 'mt-6 max-w-xl text-lg leading-relaxed opacity-90'), buttons(false, true)))) },
    { id: 'video-hero', name: 'Video hero', filters: ['Full Width'], videos: 1, desc: 'A video with the headline underneath. Paste your own video link after inserting.',
      node: section('bg-neutral-950 py-16 text-white md:py-24', wrap(el('div', 'mx-auto max-w-3xl text-center', V('eyebrow', 'p', `${EYEBROW} mb-4 opacity-80`), V('heading', 'h1', 'text-4xl font-semibold leading-tight tracking-tight md:text-6xl'), V('text', 'p', 'mx-auto mt-5 max-w-xl text-lg opacity-85')), VID(0, 'mt-10 rounded-2xl md:mt-14'), buttons(true, true, 'mt-10'))) },
    { id: 'editorial-hero', name: 'Editorial hero', filters: ['Editorial'], pics: 1, desc: 'A very large headline set against a small column of text, with a wide picture below.',
      node: section('py-16 md:py-24', wrap(el('div', 'grid gap-8 md:grid-cols-12 md:items-end', el('div', 'md:col-span-8', V('eyebrow', 'p', `${EYEBROW} mb-5`), V('heading', 'h1', 'font-serif text-5xl font-medium leading-[1.05] tracking-tight md:text-8xl')), el('div', 'md:col-span-4', V('text', 'p', LEAD), buttons(false, false, 'mt-6'))), PIC(0, 'mt-12 aspect-[21/9] w-full rounded-lg object-cover md:mt-16'))) },
    { id: 'collage-hero', name: 'Image collage hero', filters: ['Split'], pics: 3, desc: 'Text beside a collage of three pictures at different sizes.',
      node: section('py-16 md:py-24', wrap(el('div', 'grid items-center gap-10 md:grid-cols-2 md:gap-14', el('div', '', V('eyebrow', 'p', `${EYEBROW} mb-4`), V('heading', 'h1', 'text-4xl font-semibold leading-tight tracking-tight md:text-6xl'), V('text', 'p', `${LEAD} mt-6`), buttons()),
        el('div', 'grid grid-cols-6 grid-rows-6 gap-3', PIC(0, 'col-span-4 row-span-4 h-full w-full rounded-2xl object-cover'), PIC(1, 'col-span-2 row-span-3 h-full w-full rounded-2xl object-cover'), PIC(2, 'col-span-4 col-start-3 row-span-2 h-full w-full rounded-2xl object-cover'))))) },
    { id: 'minimal-type', name: 'Minimal typography hero', filters: ['Minimal'], desc: 'Only words: a huge headline and one line of text. No pictures needed.',
      node: section('py-24 md:py-40', wrap(V('eyebrow', 'p', `${EYEBROW} mb-6`), V('heading', 'h1', 'max-w-5xl text-5xl font-semibold leading-[1.05] tracking-tight md:text-8xl'), V('text', 'p', `${LEAD} mt-8 max-w-xl`), buttons(false, false, 'mt-10'))) },
    { id: 'statistics-hero', name: 'Statistics hero', filters: ['Centered', 'Minimal'], items: 4, fixed: true, desc: 'A centred headline with four key figures underneath.',
      node: section('py-20 text-center md:py-32', wrap(el('div', 'mx-auto max-w-3xl', V('eyebrow', 'p', `${EYEBROW} mb-4`), V('heading', 'h1', 'text-4xl font-semibold leading-tight tracking-tight md:text-6xl'), V('text', 'p', `${LEAD} mt-6`), buttons(true)), stats('mx-auto mt-14 grid max-w-4xl grid-cols-2 gap-8 border-t border-black/10 pt-10 md:grid-cols-4'))) }
  ]
};
