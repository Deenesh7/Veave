/**
 * Layout templates for EXISTING sections (team and leadership, images, testimonials, portfolio, products), described as DATA.
 *
 * A template does not hold any content. It says how a list of records (picture, name, designation, text, link, price) is arranged:
 * the classes of the list, of one card and of each part of a card. One renderer (templateSectionTransform) turns the records already
 * in a section into JSX with these classes, and the studio draws its live preview from the same table (see scripts/syncSectionLayouts.cjs),
 * so what the owner previews is what the website receives.
 *
 * Only Tailwind utilities and plain elements are used; secondary text uses opacity and borders use ring-black/10, so the colours the
 * section already has (its own background and text colour) keep working on any theme.
 */
const { LAYOUTS: CLASSIC } = require('./templateImageLayouts');

const FAMILIES = {
  team: { label: 'Team and leadership', structure: 'profile' },
  images: { label: 'Images', structure: 'profile' },
  testimonials: { label: 'Testimonials', structure: 'quote' },
  portfolio: { label: 'Portfolio', structure: 'profile' },
  products: { label: 'Products', structure: 'profile' }
};

const PROFILE = {
  list: '', track: '', card: 'flex flex-col', media: 'aspect-[4/5] overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover object-top',
  body: 'mt-4', title: 'text-xl font-semibold leading-snug', sub: 'mt-1 text-sm font-medium uppercase tracking-wide opacity-70', price: 'mt-2 text-lg font-semibold',
  text: 'mt-3 text-sm leading-relaxed opacity-80', link: 'mt-3 inline-block text-sm font-semibold underline underline-offset-4', extra: 'mt-3'
};
const QUOTE = {
  list: '', track: '', card: 'flex h-full flex-col justify-between rounded-2xl p-6 ring-1 ring-black/10', media: '', img: 'h-12 w-12 shrink-0 rounded-full object-cover',
  body: '', title: 'text-sm font-semibold', sub: 'text-xs opacity-70', price: 'text-sm font-semibold', text: 'text-base leading-relaxed', link: 'mt-3 inline-block text-sm font-semibold underline underline-offset-4',
  byline: 'mt-6 flex items-center gap-3', extra: 'mt-3'
};
const BARE = { ...PROFILE, card: 'overflow-hidden rounded-lg', media: 'w-full overflow-hidden', img: 'h-full w-full object-cover', body: 'mt-2', title: 'text-sm font-medium', sub: 'text-xs opacity-70' };

const CAROUSEL_TRACK = 'flex snap-x snap-mandatory gap-5 overflow-x-auto scroll-smooth pb-4 [scrollbar-width:thin]';
const BUTTON = 'absolute top-1/2 z-10 hidden h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-white text-lg text-black shadow-md ring-1 ring-black/10 hover:bg-neutral-100 md:flex';

// `first` overrides how the first card looks (a featured profile / quotation). Tokens become Tailwind `first:` / `group-first:` variants.
const prefixToken = (token, variant) => { const at = token.lastIndexOf(':'); return at < 0 ? `${variant}:${token}` : `${token.slice(0, at)}:${variant}:${token.slice(at + 1)}`; };
const prefixed = (classes, variant) => String(classes || '').split(/\s+/).filter(Boolean).map((token) => prefixToken(token, variant)).join(' ');

function compile(base, over, first) {
  const parts = { ...base, ...over };
  if (first) for (const [part, classes] of Object.entries(first)) parts[part] = `${parts[part] || ''} ${prefixed(classes, part === 'card' ? 'first' : 'group-first')}`.trim();
  if (first) parts.card = `group ${parts.card}`;
  return parts;
}

function make(family, defs) {
  const base = family === 'testimonials' ? QUOTE : family === 'images' ? BARE : PROFILE;
  return defs.map(({ id, name, group, description, over = {}, first = null, carousel = false, side = false, firstStructure }) => ({
    id: `${family}-${id}`, family, name, group, description, carousel, side, featured: Boolean(first),
    parts: compile(base, carousel ? { track: CAROUSEL_TRACK, ...over } : over, first), firstStructure: firstStructure || null
  }));
}

const grid = (cols, gap = 'gap-6 md:gap-8') => `grid grid-cols-1 ${gap} ${cols}`;
const slide = 'w-[85%] shrink-0 snap-center sm:w-[46%] lg:w-[31%]';

const TEMPLATES = [
  ...make('team', [
    { id: 'grid-2', name: 'Two-column grid', group: 'Grid', description: 'Two large portraits per row, name and designation underneath. Gives each leader room.', over: { list: grid('sm:grid-cols-2', 'gap-8 md:gap-12'), media: 'aspect-[4/5] overflow-hidden rounded-xl bg-black/5' } },
    { id: 'grid-3', name: 'Three-column grid', group: 'Grid', description: 'Three portraits per row. A balanced default for leadership pages.', over: { list: grid('sm:grid-cols-2 lg:grid-cols-3') } },
    { id: 'grid-4', name: 'Four-column grid', group: 'Grid', description: 'Four compact portraits per row. Best for larger teams.', over: { list: grid('sm:grid-cols-2 lg:grid-cols-4', 'gap-5 md:gap-6'), media: 'aspect-[3/4] overflow-hidden rounded-lg bg-black/5', title: 'text-lg font-semibold leading-snug' } },
    { id: 'masonry', name: 'Masonry', group: 'Grid', description: 'Portraits of varied heights flow into columns for a lively, magazine feel.',
      over: { list: 'columns-1 gap-6 sm:columns-2 lg:columns-3', card: 'mb-6 flex break-inside-avoid flex-col [&:nth-child(3n+2)>figure]:aspect-square [&:nth-child(3n)>figure]:aspect-[3/4]' } },
    { id: 'horizontal', name: 'Horizontal profile cards', group: 'Cards', description: 'A card per person with a round-cornered portrait on the left and the details on the right.',
      over: { list: grid('lg:grid-cols-2'), card: 'flex flex-row items-center gap-5 rounded-2xl p-4 ring-1 ring-black/10', media: 'h-28 w-28 shrink-0 overflow-hidden rounded-xl bg-black/5 sm:h-36 sm:w-36', body: 'min-w-0' } },
    { id: 'vertical', name: 'Vertical profile cards', group: 'Cards', description: 'Framed cards with the portrait on top and centred details below.',
      over: { list: grid('sm:grid-cols-2 lg:grid-cols-3'), card: 'flex flex-col overflow-hidden rounded-2xl text-center shadow-sm ring-1 ring-black/10', media: 'aspect-[4/5] w-full overflow-hidden bg-black/5', body: 'p-5' } },
    { id: 'featured', name: 'Featured leadership profile', group: 'Feature', description: 'The first person is shown large with their full details; the others follow in a grid.',
      over: { list: grid('md:grid-cols-2 lg:grid-cols-3', 'gap-8 md:gap-10') },
      first: { card: 'md:col-span-2 lg:col-span-3 md:grid md:grid-cols-2 md:items-center md:gap-10', media: 'md:aspect-[5/4]', body: 'md:mt-0', title: 'md:text-4xl', sub: 'md:text-base', text: 'md:text-base' } },
    { id: 'image-left', name: 'Image left, text right', group: 'Feature', description: 'One row per person: portrait on the left, name, designation and text on the right.',
      over: { list: 'flex flex-col gap-10 md:gap-14', card: 'grid grid-cols-1 items-center gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] md:gap-10', media: 'aspect-[4/3] overflow-hidden rounded-xl bg-black/5', body: 'md:mt-0', title: 'text-2xl font-semibold md:text-3xl', text: 'mt-3 text-base leading-relaxed opacity-80' } },
    { id: 'carousel', name: 'Carousel', group: 'Slider', description: 'A swipeable row of profiles with previous and next buttons.', carousel: true, over: { card: `flex flex-col ${slide}` } },
    { id: 'editorial', name: 'Editorial profile layout', group: 'Feature', description: 'Large serif names, a tall portrait and the portrait side alternating from row to row.',
      over: { list: 'flex flex-col gap-16 md:gap-24', card: 'grid grid-cols-1 items-center gap-6 md:grid-cols-12 md:gap-12 md:even:[&>figure]:order-2', media: 'aspect-[4/5] overflow-hidden bg-black/5 md:col-span-5', body: 'md:col-span-7 md:mt-0', title: 'font-serif text-3xl leading-tight md:text-5xl', sub: 'mt-3 text-xs font-semibold uppercase tracking-[0.2em] opacity-70', text: 'mt-5 text-lg leading-relaxed opacity-80' } }
  ]),
  ...make('images', [
    { id: 'grid-simple', name: 'Grid Simple', group: 'Grid', description: 'An even grid of equal pictures.', over: { list: 'grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4', media: 'aspect-[4/3] w-full overflow-hidden' } },
    { id: 'grid-strips', name: 'Grid Strips', group: 'Grid', description: 'Wide panoramic strips stacked one under another.', over: { list: 'flex flex-col gap-3 md:gap-4', media: 'aspect-[21/9] w-full overflow-hidden' } },
    { id: 'grid-masonry', name: 'Grid Masonry', group: 'Grid', description: 'Pictures keep different heights and flow into columns.',
      over: { list: 'columns-2 gap-3 md:columns-3 md:gap-4', card: 'mb-3 break-inside-avoid overflow-hidden rounded-lg md:mb-4 [&:nth-child(3n+1)>figure]:aspect-[3/4] [&:nth-child(3n+2)>figure]:aspect-square [&:nth-child(3n)>figure]:aspect-[4/3]', media: 'aspect-[4/5] w-full overflow-hidden' } },
    { id: 'slideshow-simple', name: 'Slideshow Simple', group: 'Slideshow', description: 'One picture at a time in a centred frame, swipe or use the arrows.', carousel: true, over: { list: 'mx-auto max-w-4xl', card: 'w-full shrink-0 snap-center overflow-hidden rounded-lg', media: 'aspect-[16/9] w-full overflow-hidden' } },
    { id: 'slideshow-full', name: 'Slideshow Full', group: 'Slideshow', description: 'One wide cinematic picture at a time across the whole section.', carousel: true, over: { track: 'flex snap-x snap-mandatory overflow-x-auto scroll-smooth', card: 'w-full shrink-0 snap-center overflow-hidden', media: 'aspect-[16/10] w-full overflow-hidden md:aspect-[21/9]' } },
    { id: 'slideshow-reel', name: 'Slideshow Reel', group: 'Slideshow', description: 'A continuous reel of tall pictures to scroll through.', carousel: true, over: { track: 'flex snap-x gap-3 overflow-x-auto scroll-smooth pb-4', card: 'w-52 shrink-0 snap-start overflow-hidden rounded-lg sm:w-60 md:w-72', media: 'aspect-[3/4] w-full overflow-hidden' } },
    { id: 'collage', name: 'Editorial Collage', group: 'Collage', description: 'A large lead picture with smaller ones around it, repeating down the section.',
      over: { list: 'grid auto-rows-[140px] grid-cols-2 gap-3 md:auto-rows-[190px] md:grid-cols-6 md:gap-4', card: 'h-full overflow-hidden rounded-lg [&:nth-child(5n+1)]:col-span-2 [&:nth-child(5n+1)]:row-span-2 md:[&:nth-child(5n+1)]:col-span-4 md:[&:nth-child(5n+3)]:row-span-2 md:[&:nth-child(5n+2)]:col-span-2 md:[&:nth-child(5n+3)]:col-span-2 md:[&:nth-child(5n+4)]:col-span-2 md:[&:nth-child(5n)]:col-span-2', media: 'h-full w-full overflow-hidden' } }
  ]),
  ...make('testimonials', [
    { id: 'cards-2', name: 'Two-column cards', group: 'Cards', description: 'Quotation cards, two per row.', over: { list: grid('md:grid-cols-2') } },
    { id: 'cards-3', name: 'Three-column cards', group: 'Cards', description: 'Quotation cards, three per row.', over: { list: grid('md:grid-cols-2 lg:grid-cols-3') } },
    { id: 'featured', name: 'Featured quotation', group: 'Feature', description: 'The first quotation is large and prominent; the rest follow in two columns.',
      over: { list: grid('md:grid-cols-2') }, first: { card: 'md:col-span-2 p-8 md:p-12', text: 'md:text-2xl md:font-medium md:leading-snug', title: 'md:text-base', img: 'md:h-16 md:w-16' } },
    { id: 'carousel', name: 'Carousel', group: 'Slider', description: 'Quotations in a swipeable row with previous and next buttons.', carousel: true, over: { card: `flex flex-col justify-between rounded-2xl p-6 ring-1 ring-black/10 ${slide}` } },
    { id: 'horizontal', name: 'Horizontal layout', group: 'Cards', description: 'Each quotation in a wide row with the person’s picture on the left.', side: true,
      over: { list: 'flex flex-col gap-5', card: 'flex flex-col gap-5 rounded-2xl p-6 ring-1 ring-black/10 md:flex-row md:items-center md:gap-8', img: 'h-20 w-20 shrink-0 rounded-full object-cover md:h-24 md:w-24', byline: 'mt-4' } }
  ]),
  ...make('portfolio', [
    { id: 'grid-2', name: 'Two-column', group: 'Grid', description: 'Large project tiles, two per row.', over: { list: grid('sm:grid-cols-2', 'gap-8 md:gap-10'), media: 'aspect-[4/3] overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover' } },
    { id: 'grid-3', name: 'Three-column', group: 'Grid', description: 'Project tiles, three per row.', over: { list: grid('sm:grid-cols-2 lg:grid-cols-3'), media: 'aspect-[4/3] overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover' } },
    { id: 'grid-4', name: 'Four-column', group: 'Grid', description: 'Compact project tiles, four per row.', over: { list: grid('sm:grid-cols-2 lg:grid-cols-4', 'gap-5'), media: 'aspect-square overflow-hidden rounded-lg bg-black/5', img: 'h-full w-full object-cover', title: 'text-lg font-semibold leading-snug' } },
    { id: 'masonry', name: 'Masonry', group: 'Grid', description: 'Project images of varied heights flowing into columns.',
      over: { list: 'columns-1 gap-6 sm:columns-2 lg:columns-3', card: 'mb-6 flex break-inside-avoid flex-col [&:nth-child(3n+2)>figure]:aspect-[3/4] [&:nth-child(3n)>figure]:aspect-square', media: 'aspect-[4/3] overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover' } },
    { id: 'featured', name: 'Featured project', group: 'Feature', description: 'The first project is shown large beside its description; the others follow below.',
      over: { list: grid('md:grid-cols-2 lg:grid-cols-3', 'gap-8'), media: 'aspect-[4/3] overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover' },
      first: { card: 'md:col-span-2 lg:col-span-3 md:grid md:grid-cols-2 md:items-center md:gap-10', media: 'md:aspect-[16/10]', body: 'md:mt-0', title: 'md:text-4xl', text: 'md:text-base' } },
    { id: 'carousel', name: 'Carousel', group: 'Slider', description: 'Projects in a swipeable row with previous and next buttons.', carousel: true, over: { card: `flex flex-col ${slide}`, media: 'aspect-[4/3] overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover' } }
  ]),
  ...make('products', [
    { id: 'grid-2', name: 'Two-column', group: 'Grid', description: 'Large product cards, two per row.', over: { list: grid('sm:grid-cols-2', 'gap-8 md:gap-10'), media: 'aspect-square overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover', title: 'text-lg font-medium' } },
    { id: 'grid-3', name: 'Three-column', group: 'Grid', description: 'Product cards, three per row.', over: { list: grid('sm:grid-cols-2 lg:grid-cols-3'), media: 'aspect-square overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover', title: 'text-lg font-medium' } },
    { id: 'grid-4', name: 'Four-column', group: 'Grid', description: 'Compact product cards, four per row.', over: { list: grid('sm:grid-cols-2 lg:grid-cols-4', 'gap-5'), media: 'aspect-square overflow-hidden rounded-lg bg-black/5', img: 'h-full w-full object-cover', title: 'text-base font-medium' } },
    { id: 'carousel', name: 'Product carousel', group: 'Slider', description: 'Products in a swipeable row with previous and next buttons.', carousel: true, over: { card: `flex flex-col ${slide}`, media: 'aspect-square overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover', title: 'text-lg font-medium' } },
    { id: 'featured', name: 'Featured product', group: 'Feature', description: 'The first product is shown large with its details; the others follow in a grid.',
      over: { list: grid('md:grid-cols-2 lg:grid-cols-3', 'gap-8'), media: 'aspect-square overflow-hidden rounded-xl bg-black/5', img: 'h-full w-full object-cover', title: 'text-lg font-medium' },
      first: { card: 'md:col-span-2 lg:col-span-3 md:grid md:grid-cols-2 md:items-center md:gap-10', media: 'md:aspect-[5/4]', body: 'md:mt-0', title: 'md:text-4xl', price: 'md:text-2xl', text: 'md:text-base' } }
  ])
];

for (const item of TEMPLATES) item.parts.button = BUTTON;

// The 15 image layouts the studio already offered for the sections it generated itself. They only apply to such sections.
const CLASSIC_TEMPLATES = CLASSIC.map((layout) => ({ id: `classic:${layout.id}`, family: 'images', engine: 'classic', classicId: layout.id, name: layout.name, group: `Classic · ${layout.group}`,
  description: 'A prebuilt picture composition with a fixed number of places.', grid: layout.grid, slots: layout.slots }));

const BY_ID = new Map([...TEMPLATES, ...CLASSIC_TEMPLATES].map((item) => [item.id, item]));
const getTemplate = (id) => BY_ID.get(String(id || '')) || null;
const templatesFor = (family, { classic = false } = {}) => [...TEMPLATES.filter((item) => item.family === family), ...(classic && family === 'images' ? CLASSIC_TEMPLATES : [])];

module.exports = { FAMILIES, TEMPLATES, CLASSIC_TEMPLATES, getTemplate, templatesFor };
