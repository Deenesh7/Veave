const dsl = require('./dsl');
const b = require('./blocks');
const { el, V, F, EACH, withAttrs } = dsl;
const { EYEBROW, H2, LEAD, SEC, CARD, GRID, section, wrap, head } = b;

const QUESTION = 'flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-left text-lg font-medium [&::-webkit-details-marker]:hidden';
const PLUS = el('span', 'shrink-0 text-2xl leading-none opacity-50 transition group-open:rotate-45', '+');
const item = (classes = 'group border-b border-black/10') => withAttrs(el('details', classes, el('summary', QUESTION, F('title', 'span'), PLUS), F('text', 'p', 'pb-5 pr-10 leading-relaxed opacity-75')), {});
const tagged = () => el('details', 'group border-b border-black/10', el('summary', QUESTION, el('span', '', F('sub', 'span', `${EYEBROW} mb-1 block`), F('title', 'span')), PLUS), F('text', 'p', 'pb-5 pr-10 leading-relaxed opacity-75'));
const SEARCH = '(event) => { const query = event.currentTarget.value.toLowerCase(); event.currentTarget.closest("section").querySelectorAll("[data-faq]").forEach((node) => { node.hidden = query !== "" && !node.textContent.toLowerCase().includes(query); }); }';

module.exports = {
  id: 'faqs', name: 'FAQs', filters: ['Accordion', 'Balanced', 'Two Column', 'Feature', 'Minimal'], ai: { pictures: false, text: true },
  templates: [
    { id: 'accordion', name: 'Accordion', filters: ['Accordion'], items: 6, desc: 'Questions that open to show the answer. One column, easy to scan.',
      node: section(SEC, wrap(el('div', 'mx-auto max-w-3xl', head(true), el('div', 'mt-10 border-t border-black/10', EACH({}, item()))))) },
    { id: 'two-column-questions', name: 'Two-column questions', filters: ['Two Column', 'Balanced'], items: 6, desc: 'Questions in two columns, each opening in place.',
      node: section(SEC, wrap(head(true), el('div', 'mt-10 grid gap-x-12 md:grid-cols-2', EACH({}, item())))) },
    { id: 'three-column-questions', name: 'Three-column questions', filters: ['Balanced'], items: 6, fixed: true, desc: 'Every question and answer in view at once, three to a row.',
      node: section(SEC, wrap(head(true), el('div', `mt-12 ${GRID('md:grid-cols-2 lg:grid-cols-3')}`, EACH({}, el('div', CARD, F('title', 'h3', 'text-lg font-semibold'), F('text', 'p', 'mt-3 text-sm leading-relaxed opacity-75')))))) },
    { id: 'categorized', name: 'Categorized FAQ', filters: ['Feature', 'Two Column'], items: 8, desc: 'The heading on the left; questions on the right, each tagged with its topic.',
      node: section(SEC, wrap(el('div', 'grid gap-10 md:grid-cols-[1fr_2fr] md:gap-16', el('div', 'md:sticky md:top-24 md:self-start', head()), el('div', 'border-t border-black/10', EACH({}, tagged()))))) },
    { id: 'searchable', name: 'Searchable FAQ', filters: ['Feature'], items: 8, desc: 'A search box above the questions that narrows the list as you type.',
      node: section(SEC, wrap(el('div', 'mx-auto max-w-3xl', head(true), withAttrs(el('input', 'mt-8 w-full rounded-full border border-black/15 bg-transparent px-5 py-3 text-sm outline-none focus:border-black/60'), { type: 'search', placeholder: 'Search the questions', 'aria-label': 'Search the questions' }, { onChange: SEARCH, onInput: SEARCH }),
        el('div', 'mt-6 border-t border-black/10', EACH({}, withAttrs(item('group border-b border-black/10'), { 'data-faq': true })))))) },
    { id: 'minimal', name: 'Minimal FAQ', filters: ['Minimal'], items: 5, fixed: true, desc: 'Plain questions and answers separated by thin lines. No icons, no interaction.',
      node: section(SEC, wrap(el('div', 'mx-auto max-w-2xl', V('heading', 'h2', 'text-3xl font-semibold tracking-tight md:text-4xl'), el('div', 'mt-10 divide-y divide-black/10', EACH({}, el('div', 'py-6', F('title', 'h3', 'text-lg font-semibold'), F('text', 'p', 'mt-2 leading-relaxed opacity-75'))))))) }
  ]
};
