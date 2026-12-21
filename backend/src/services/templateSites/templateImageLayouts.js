/**
 * Prebuilt image-section layouts (a Squarespace-style "Add a section > Images" library), described as DATA: each layout has an id, the
 * classes of its grid and the classes of every image slot (one string per slot, mobile first, `sm:`/`md:` for the larger screens). One
 * renderer turns a layout plus a list of pictures into the JSX that goes into the page, and one parser reads the pictures back out of such
 * a section, so a section can be moved to another layout without losing its pictures, their order, their alt text or their settings.
 *
 * The JSX uses only Tailwind classes and plain elements, so it works in every generated site and stays editable with the existing
 * picture tools (replace, remove, fit, radius). The same table is copied to the front end (see syncImageLayouts in /scripts), which draws
 * the layout cards from it, so a card shows exactly the composition the owner receives.
 */
const FIG = 'overflow-hidden rounded-lg';

const LAYOUTS = [
  { id: 'pair', name: 'Two side by side', group: 'Balanced',
    grid: 'grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6',
    slots: ['aspect-[4/3]', 'aspect-[4/3]'] },
  { id: 'trio-row', name: 'Three-image row', group: 'Balanced',
    grid: 'grid grid-cols-2 gap-3 sm:grid-cols-3 md:gap-5',
    slots: ['col-span-2 aspect-[16/10] sm:col-span-1 sm:aspect-[4/5]', 'aspect-[4/5]', 'aspect-[4/5]'] },
  { id: 'grid-4', name: 'Four-image grid', group: 'Balanced',
    grid: 'grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4',
    slots: ['aspect-square', 'aspect-square', 'aspect-square', 'aspect-square'] },
  { id: 'hero-two', name: 'Hero and two', group: 'Feature',
    grid: 'grid grid-cols-2 gap-3 md:gap-5',
    slots: ['col-span-2 aspect-[16/8]', 'aspect-[4/3]', 'aspect-[4/3]'] },
  { id: 'hero-three', name: 'Hero and three', group: 'Feature',
    grid: 'grid grid-cols-2 gap-3 sm:grid-cols-3 md:gap-5',
    slots: ['col-span-2 aspect-[16/9] sm:col-span-3', 'aspect-[4/3]', 'aspect-[4/3]', 'col-span-2 aspect-[16/9] sm:col-span-1 sm:aspect-[4/3]'] },
  { id: 'editorial', name: 'Editorial', group: 'Flowing',
    grid: 'grid grid-cols-6 items-end gap-3 md:gap-5',
    slots: ['col-span-4 aspect-[4/3]', 'col-span-2 aspect-[3/4]', 'col-span-2 aspect-[3/4]', 'col-span-4 aspect-[16/10]'] },
  { id: 'stagger', name: 'Staggered overlap', group: 'Flowing',
    grid: 'grid grid-cols-1 gap-4 md:relative md:block md:h-[560px]',
    slots: ['aspect-[4/3] md:absolute md:left-0 md:top-0 md:aspect-[4/3] md:w-[58%]',
      'aspect-[4/3] md:absolute md:right-0 md:top-24 md:z-10 md:aspect-[3/4] md:w-[34%] md:shadow-xl',
      'aspect-[4/3] md:absolute md:bottom-0 md:left-[22%] md:z-20 md:aspect-square md:w-[28%] md:ring-8 md:ring-white'] },
  { id: 'panorama', name: 'Panorama and details', group: 'Feature',
    grid: 'grid grid-cols-6 items-start gap-3 md:gap-5',
    slots: ['col-span-6 aspect-[21/9]', 'col-span-4 aspect-[16/9]', 'col-span-2 aspect-[4/5]'] },
  { id: 'collage', name: 'Collage', group: 'Flowing',
    grid: 'grid grid-cols-6 gap-3 md:auto-rows-[120px] md:gap-4',
    slots: ['col-span-6 aspect-[16/10] md:col-span-4 md:row-span-3 md:aspect-auto', 'col-span-3 aspect-square md:col-span-2 md:row-span-1 md:aspect-auto',
      'col-span-3 aspect-square md:col-span-2 md:row-span-2 md:aspect-auto', 'col-span-3 aspect-[4/3] md:row-span-2 md:aspect-auto', 'col-span-3 aspect-[4/3] md:row-span-2 md:aspect-auto'] },
  { id: 'asymmetric', name: 'Asymmetrical gallery', group: 'Flowing',
    grid: 'grid grid-cols-12 items-start gap-3 md:gap-5',
    slots: ['col-span-12 aspect-[4/3] md:col-span-7', 'col-span-6 aspect-[3/4] md:col-span-5 md:mt-20', 'col-span-6 aspect-square md:col-span-4 md:-mt-10', 'col-span-12 aspect-[16/9] md:col-span-8'] },
  { id: 'two-columns', name: 'Two columns', group: 'Balanced',
    grid: 'grid grid-cols-1 items-start gap-4 md:grid-cols-2 md:gap-6',
    slots: ['aspect-[3/4]', 'aspect-[3/4] md:mt-16', 'aspect-[4/3]', 'aspect-[4/3] md:mt-16'] },
  { id: 'three-columns', name: 'Three columns', group: 'Balanced',
    grid: 'grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-3 md:gap-5',
    slots: ['aspect-[4/3]', 'aspect-[4/3]', 'aspect-[4/3]', 'aspect-[4/3]', 'aspect-[4/3]', 'aspect-[4/3]'] },
  { id: 'magazine', name: 'Magazine', group: 'Feature',
    grid: 'grid grid-cols-2 gap-3 md:grid-cols-4 md:auto-rows-[180px] md:gap-4',
    slots: ['col-span-2 aspect-[4/3] md:row-span-3 md:aspect-auto', 'aspect-[3/4] md:row-span-2 md:aspect-auto', 'aspect-[3/4] md:row-span-2 md:aspect-auto',
      'col-span-2 aspect-[16/10] md:row-span-1 md:aspect-auto'] },
  { id: 'big-left-grid', name: 'Large left, grid right', group: 'Feature',
    grid: 'grid grid-cols-2 gap-3 md:grid-cols-4 md:grid-rows-2 md:gap-4',
    slots: ['col-span-2 aspect-[4/3] md:row-span-2 md:aspect-auto', 'aspect-square md:aspect-auto', 'aspect-square md:aspect-auto', 'aspect-square md:aspect-auto', 'aspect-square md:aspect-auto'] },
  { id: 'big-right-stack', name: 'Large right, stack left', group: 'Feature',
    grid: 'grid grid-cols-2 gap-3 md:grid-cols-3 md:grid-rows-3 md:gap-4',
    slots: ['aspect-[4/3] md:aspect-auto md:col-start-1 md:row-start-1', 'aspect-[4/3] md:aspect-auto md:col-start-1 md:row-start-2', 'aspect-[4/3] md:aspect-auto md:col-start-1 md:row-start-3',
      'col-span-2 aspect-[4/3] md:col-span-2 md:col-start-2 md:row-span-3 md:row-start-1 md:aspect-auto'] }
];

// A place with no picture of the owner's shows a painted scene (sky, sun, hills) rather than a grey box, so a new section looks finished at once.
const PALETTES = [['#f6d5a8', '#f2994a', '#5b8c5a', '#2f5d50'], ['#bcdcf2', '#fff3c4', '#6fa8a0', '#35605f'], ['#e9c7d9', '#fbe9a6', '#9a7fb0', '#4b3a6b'], ['#cfe7c8', '#ffe08a', '#7aa874', '#365c3d'], ['#f3c4b3', '#ffd9a0', '#c4745b', '#6b3a2e'], ['#c9d6f2', '#ffffff', '#6f86b8', '#2d3f6e']];
function sceneFor(n) {
  const [sky, sun, far, near] = PALETTES[n % PALETTES.length];
  const x = 120 + ((n * 97) % 360);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 450" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${sky}"/><stop offset="1" stop-color="#ffffff"/></linearGradient></defs><rect width="600" height="450" fill="url(#g)"/><circle cx="${x}" cy="120" r="46" fill="${sun}"/><path d="M0 300 Q150 210 300 280 T600 250 V450 H0Z" fill="${far}"/><path d="M0 360 Q200 290 360 350 T600 330 V450 H0Z" fill="${near}"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// Gallery types: they take ANY number of pictures. `cycle` means the slot classes repeat for as many pictures as there are, so nothing is dropped
// and nothing is invented. The slideshows scroll sideways and snap to a picture (swipe, trackpad or scroll bar; no script is needed).
const GALLERIES = [
  { id: 'gallery-simple', name: 'Grid: Simple', group: 'Gallery', cycle: true, grid: 'grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4', slots: ['aspect-square'] },
  { id: 'gallery-strips', name: 'Grid: Strips', group: 'Gallery', cycle: true, grid: 'grid grid-cols-1 gap-3 md:gap-4', slots: ['aspect-[16/6]'] },
  { id: 'gallery-masonry', name: 'Grid: Masonry', group: 'Gallery', cycle: true, grid: 'columns-2 gap-3 md:columns-3 md:gap-4',
    slots: ['mb-3 break-inside-avoid aspect-[3/4] md:mb-4', 'mb-3 break-inside-avoid aspect-square md:mb-4', 'mb-3 break-inside-avoid aspect-[4/3] md:mb-4', 'mb-3 break-inside-avoid aspect-[4/5] md:mb-4', 'mb-3 break-inside-avoid aspect-[3/4] md:mb-4', 'mb-3 break-inside-avoid aspect-[16/10] md:mb-4'] },
  { id: 'slideshow-simple', name: 'Slideshow: Simple', group: 'Gallery', cycle: true, grid: 'flex snap-x snap-mandatory gap-4 overflow-x-auto pb-3', slots: ['aspect-[4/3] w-[80%] shrink-0 snap-center md:w-[60%]'] },
  { id: 'slideshow-full', name: 'Slideshow: Full', group: 'Gallery', cycle: true, grid: 'flex snap-x snap-mandatory overflow-x-auto pb-3', slots: ['aspect-[16/9] w-full shrink-0 snap-center'] },
  { id: 'slideshow-reel', name: 'Slideshow: Reel', group: 'Gallery', cycle: true, grid: 'flex snap-x gap-3 overflow-x-auto pb-3', slots: ['aspect-[3/4] w-[42%] shrink-0 snap-start md:w-[24%]'] }
];
LAYOUTS.unshift(...GALLERIES);

const BY_ID = new Map(LAYOUTS.map((layout) => [layout.id, layout]));
const DEFAULT_SIZE = 'aspect-[4/3]';
// Where pictures beyond the layout's slots go, so nothing the owner added is dropped by a layout with fewer places.
const EXTRA_GRID = 'mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 md:mt-4 md:gap-4';

const attr = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const unattr = (value) => String(value ?? '').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&amp;/g, '&');

const slotClassOf = (layout, i) => (layout.cycle ? layout.slots[i % layout.slots.length] : layout.slots[i]);
const catalog = () => LAYOUTS.map((layout) => ({ ...layout, slotCount: layout.cycle ? null : layout.slots.length }));
// Ids that older sections were made with and that are now served by a newer layout.
const ALIASES = { masonry: 'gallery-masonry' };
const getLayout = (id) => BY_ID.get(ALIASES[String(id || '')] || String(id || '')) || null;

/** One picture element. `style` is the picture's own settings (fit, radius ...) carried over verbatim when it changes layout. */
function figure(slotClass, picture, n) {
  const style = picture.style ? ` style=${picture.style}` : '';
  return `<figure data-slot="${n}" className="${FIG} ${slotClass}"><img src="${attr(picture.src)}" alt="${attr(picture.alt)}" loading="lazy" className="h-full w-full object-cover"${style} /></figure>`;
}

/** The grid element of a layout, holding every picture (the ones beyond the layout's places go into a second plain grid). */
function renderGrid(layout, pictures) {
  if (layout.cycle) return ['<div data-image-grid className="' + layout.grid + '">', ...pictures.map((picture, i) => `  ${figure(slotClassOf(layout, i), picture, i + 1)}`), '</div>'].join('\n');
  const places = layout.slots.length;
  const main = layout.slots.map((slotClass, i) => figure(slotClass, pictures[i], i + 1));
  const extra = pictures.slice(places).map((picture, i) => figure(`${DEFAULT_SIZE}`, picture, places + i + 1));
  const out = [`<div data-image-grid className="${layout.grid}">`, ...main.map((line) => `  ${line}`), '</div>'];
  if (extra.length) out.push(`<div data-image-extra className="${EXTRA_GRID}">`, ...extra.map((line) => `  ${line}`), '</div>');
  return out.join('\n');
}

/** Pictures the layout needs that were not given are filled with the site's neutral placeholder (never with a copy of another picture). */
function fillPictures(layout, pictures, placeholder) {
  const out = pictures.map((p) => ({ src: p.src, alt: p.alt || '', style: p.style || '' }));
  let made = 0;
  // A gallery type fits whatever pictures there are; it only needs a few to look like a gallery when it starts empty.
  const want = layout.cycle ? (pictures.length ? 0 : 6) : layout.slots.length;
  while (out.length < want) { out.push({ src: (placeholder || sceneFor)(out.length), alt: 'Add your image', style: '' }); made += 1; }
  return { pictures: out, placeholders: made, extra: layout.cycle ? 0 : Math.max(0, pictures.length - layout.slots.length) };
}

/** A complete new image section for a page. */
function renderSection(layoutId, { pictures = [], placeholder, title = '', domId = '' } = {}) {
  const layout = getLayout(layoutId);
  if (!layout) throw new Error('Unknown image layout.');
  const filled = fillPictures(layout, pictures, placeholder);
  const heading = title ? `\n      <h2 className="mb-6 text-2xl font-semibold md:mb-8 md:text-4xl">${attr(title)}</h2>` : '';
  const grid = renderGrid(layout, filled.pictures).split('\n').map((line) => `      ${line}`).join('\n');
  const jsx = `{/* Images: ${layout.name} */}\n<section data-image-layout="${layout.id}"${domId ? ` id="${attr(domId)}"` : ''} aria-label="${attr(title || layout.name)}" className="py-12 md:py-20">\n  <div className="mx-auto w-full max-w-6xl px-4 md:px-6">${heading}\n${grid}\n  </div>\n</section>`;
  return { jsx, placeholders: filled.placeholders, extra: filled.extra };
}

/** The pictures of an image section, in order: [{ src, alt, style }]. A picture whose src is not a plain string is kept as `dynamic`. */
function readPictures(sectionSource) {
  const out = [];
  for (const m of String(sectionSource).matchAll(/<img\b([^>]*?)\/?>/g)) {
    const attrs = m[1];
    const src = /\bsrc="([^"]*)"/.exec(attrs) || /\bsrc='([^']*)'/.exec(attrs);
    const alt = /\balt="([^"]*)"/.exec(attrs) || /\balt='([^']*)'/.exec(attrs);
    const style = /\bstyle=(\{\{[^}]*\}\})/.exec(attrs);
    out.push({ src: src ? unattr(src[1]) : '', alt: alt ? unattr(alt[1]) : '', style: style ? style[1] : '' });
  }
  return out;
}

const layoutOfSection = (sectionSource) => (/\bdata-image-layout="([a-z0-9-]+)"/.exec(String(sectionSource).slice(0, 600)) || [])[1] || null;

const sizeOf = (layout) => (layout.cycle ? 6 : layout.slots.length);
module.exports = { sizeOf, slotClassOf, sceneFor, LAYOUTS, catalog, getLayout, renderGrid, renderSection, readPictures, layoutOfSection, fillPictures };
