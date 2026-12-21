/** Class strings and small pieces every category uses, so the templates stay short and look like one family. Only Tailwind utilities and
 *  plain elements: text inherits the site's colours (secondary text uses opacity, borders use ring-black/10), so any theme still works. */
const { el, V, F, PIC, IPIC, EACH } = require('./dsl');

const WRAP = 'mx-auto max-w-6xl px-6';
const EYEBROW = 'text-xs font-semibold uppercase tracking-[0.2em] opacity-60';
const H2 = 'text-3xl font-semibold leading-tight tracking-tight md:text-5xl';
const LEAD = 'text-base leading-relaxed opacity-75 md:text-lg';
const BTN = 'inline-flex items-center justify-center rounded-full bg-neutral-900 px-6 py-3 text-sm font-semibold text-white transition hover:bg-neutral-700';
const BTN_LIGHT = 'inline-flex items-center justify-center rounded-full bg-white px-6 py-3 text-sm font-semibold text-neutral-900 transition hover:bg-neutral-200';
const BTN_LINE = 'inline-flex items-center justify-center rounded-full px-6 py-3 text-sm font-semibold ring-1 ring-current transition hover:bg-black/5';
const BTN_LINE_LIGHT = 'inline-flex items-center justify-center rounded-full px-6 py-3 text-sm font-semibold text-white ring-1 ring-white/70 transition hover:bg-white/10';
const SEC = 'py-16 md:py-24';
const CARD = 'rounded-2xl p-6 ring-1 ring-black/10';
const GRID = (cols, gap = 'gap-6 md:gap-8') => `grid grid-cols-1 ${gap} ${cols}`;
const SCROLL = 'flex snap-x snap-mandatory gap-5 overflow-x-auto scroll-smooth pb-4 [scrollbar-width:thin]';
const SLIDE = 'w-[82%] shrink-0 snap-center sm:w-[46%] lg:w-[31%]';

const section = (classes, ...k) => el('section', classes, ...k);
const wrap = (...k) => el('div', WRAP, ...k);
const head = (center = false) => el('div', center ? 'mx-auto max-w-2xl text-center' : 'max-w-2xl', V('eyebrow', 'p', `${EYEBROW} mb-3`), V('heading', 'h2', H2), V('text', 'p', `${LEAD} mt-4`));
const buttons = (center = false, dark = false, space = 'mt-8') => el('div', `${space} flex flex-wrap gap-3 ${center ? 'justify-center' : ''}`.trim(), V('cta1', 'a', dark ? BTN_LIGHT : BTN, { href: '#contact' }), V('cta2', 'a', dark ? BTN_LINE_LIGHT : BTN_LINE, { href: '#about' }));
const gap = (n = 10) => `mt-${n} md:mt-${n + 4}`;

module.exports = { WRAP, EYEBROW, H2, LEAD, BTN, BTN_LIGHT, BTN_LINE, BTN_LINE_LIGHT, SEC, CARD, GRID, SCROLL, SLIDE, section, wrap, head, buttons, gap, el, V, F, PIC, IPIC, EACH };
