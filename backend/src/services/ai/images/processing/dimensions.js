/**
 * ImageDimensionCalculator: how big a picture must be for the place it is going to, decided from the section's real layout.
 *
 * The frame's proportion is read from the layout catalogue (the same one the page generator and the layout review use), the width from the
 * role of the picture (a full-width hero, a picture beside text, a card, a profile, a thumbnail) and the container the layout uses. Nothing
 * here is a fixed size for every website: two sites with different layouts get different targets.
 */
const { LAYOUTS } = require('../../composition/layoutCatalog');

// Container widths of the layout catalogue (Tailwind max-w-6xl / 5xl / 3xl) in CSS pixels.
const CONTAINER = { wide: 1152, standard: 1024, narrow: 768 };

/** The frame proportion a layout gives its picture, read from the layout's own build text ("aspect-[4/3]", "aspect-video"...). */
function frameOf(layoutId) {
  const build = String(LAYOUTS[layoutId]?.build || '');
  const arbitrary = /aspect-\[(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\]/.exec(build);
  if (arbitrary) return Number(arbitrary[1]) / Number(arbitrary[2]);
  if (/aspect-video/.test(build)) return 16 / 9;
  if (/aspect-square/.test(build)) return 1;
  return null;
}

// What each kind of place does with a picture: the width it needs (CSS px x2 for sharp screens, capped), the proportion when the layout does not say, and its default fit.
const ROLES = {
  hero: { width: 1920, aspect: 2.4, fit: 'cover', priority: true, sizes: '100vw', note: 'full-width hero banner' },
  'hero-split': { width: 1200, aspect: 4 / 3, fit: 'cover', priority: true, sizes: '(min-width: 1024px) 50vw, 100vw', note: 'hero picture beside the headline' },
  content: { width: 1200, aspect: 3 / 2, fit: 'cover', sizes: '(min-width: 1024px) 50vw, 100vw', note: 'picture beside the text of a section' },
  card: { width: 800, aspect: 4 / 3, fit: 'cover', sizes: '(min-width: 1024px) 33vw, (min-width: 640px) 50vw, 100vw', note: 'card picture' },
  gallery: { width: 800, aspect: 1, fit: 'cover', sizes: '(min-width: 1024px) 25vw, (min-width: 640px) 50vw, 100vw', note: 'gallery tile' },
  profile: { width: 600, aspect: 4 / 5, fit: 'cover', face: true, sizes: '(min-width: 1024px) 25vw, 50vw', note: 'portrait in a profile card' },
  avatar: { width: 400, aspect: 1, fit: 'cover', face: true, sizes: '160px', note: 'avatar' },
  thumbnail: { width: 400, aspect: 4 / 3, fit: 'cover', sizes: '200px', note: 'thumbnail' },
  logo: { width: 480, aspect: null, fit: 'contain', transparent: true, sizes: '240px', note: 'logo' },
  product: { width: 900, aspect: 1, fit: 'contain', sizes: '(min-width: 1024px) 33vw, 100vw', note: 'product picture' },
  background: { width: 1920, aspect: 16 / 9, fit: 'cover', sizes: '100vw', note: 'background image' }
};

// The role of a picture from the website section it was approved for, before any layout exists (the Image Research Preview).
const ROLE_OF_SECTION = { hero: 'hero', about: 'content', infrastructure: 'content', facilities: 'content', laboratories: 'content', research: 'content', programs: 'card', faculty: 'profile', achievements: 'card', events: 'gallery', gallery: 'gallery', logo: 'logo', contact: 'content' };
// The layout a section normally uses (only to read its frame; the final target is recomputed from the real plan).
const LAYOUT_OF_SECTION = { hero: 'full-width-hero', about: 'editorial-image-right', infrastructure: 'alternating-editorial', facilities: 'alternating-editorial', laboratories: 'alternating-editorial', research: 'alternating-editorial', programs: 'three-column-cards', faculty: 'profile', achievements: 'achievement-grid', events: 'gallery', gallery: 'gallery', contact: 'contact-split' };

/** The role of a picture in a planned section. */
function roleOfLayout(layoutId, approvedFor = '') {
  if (approvedFor === 'logo') return 'logo';
  if (approvedFor === 'hero' || /hero/.test(layoutId || '')) return layoutId === 'split-hero' ? 'hero-split' : 'hero';
  if (/gallery/.test(layoutId || '')) return 'gallery';
  if (layoutId === 'profile') return 'profile';
  if (layoutId === 'testimonial') return 'avatar';
  if (/cards|achievement|timeline/.test(layoutId || '')) return 'card';
  if (/editorial|page-intro|contact/.test(layoutId || '')) return 'content';
  return ROLE_OF_SECTION[approvedFor] || 'content';
}

/**
 * @param input { layout (id of the section's layout) | null, approvedFor (website section) , role? , source { width, height } }
 * @returns {{ role, width, height, aspect, fit, priority, sizes, layout, note }}
 */
function targetFor({ layout = null, approvedFor = '', role = null, source = null } = {}) {
  const layoutId = layout || LAYOUT_OF_SECTION[approvedFor] || null;
  const resolved = role || (layout ? roleOfLayout(layout, approvedFor) : (ROLE_OF_SECTION[approvedFor] || 'content'));
  const spec = ROLES[resolved] || ROLES.content;
  if (spec.aspect === null) {
    // A logo keeps its own proportion; only its largest side is bounded.
    const aspect = source ? source.width / source.height : 1;
    const width = aspect >= 1 ? spec.width : Math.round(spec.width * aspect);
    return { role: resolved, width, height: Math.round(width / aspect), aspect, fit: spec.fit, transparent: true, priority: false, sizes: spec.sizes, layout: layoutId, note: spec.note };
  }
  // The layout decides the proportion when it states one (a hero banner of the full-width layout, the 4:3 frame of an editorial picture...).
  const frame = layoutId && layout ? frameOf(layoutId) : (layoutId ? frameOf(layoutId) : null);
  const aspect = (resolved === 'hero' && !layout ? ROLES.hero.aspect : (frame || spec.aspect));
  const width = spec.width;
  return { role: resolved, width, height: Math.round(width / aspect), aspect, fit: spec.fit, face: Boolean(spec.face), priority: Boolean(spec.priority), sizes: spec.sizes, layout: layoutId, note: spec.note, container: CONTAINER[LAYOUTS[layoutId]?.width] || null };
}

module.exports = { targetFor, frameOf, roleOfLayout, ROLES, ROLE_OF_SECTION, LAYOUT_OF_SECTION, CONTAINER };
