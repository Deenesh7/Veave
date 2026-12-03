/**
 * The layouts a content section can take, and how each is built (a vocabulary of capabilities, not a mapping from content kinds). A layout
 * declares the SHAPE of data it suits (`fit`): how many records, how much text each has, whether they carry numbers, dates, a name or a picture.
 * The planner picks by that shape (or a model picks by meaning from this list); no layout belongs to a kind of organisation or a kind of content.
 *
 * Every recipe uses the template's own design tokens and layout components (Section / Container / the semantic colour classes); it
 * only says how the elements are arranged, so the site keeps its theme. The section's root element carries data-layout="<id>", which the
 * content gate checks (the plan was followed) and which makes the layout visible in the rendered page.
 */
const LAYOUTS = {
  'prose-split': { family: 'prose', alt: 'prose-editorial', columns: { base: 1, lg: 2 }, spacing: 'py-16 md:py-24', typography: 'h2 display size with a short eyebrow above; body text 1.0625rem with relaxed leading, max 65ch', recipe: 'two columns from lg (text 7/12, picture 5/12, picture on the side that alternates with the previous section); one column below lg with the picture first at a fixed aspect-[4/3]. Heading, one lead paragraph in larger type, then the remaining paragraphs. The picture is a single frame with object-cover and rounded-none or the template\'s own radius.' },
  'prose-editorial': { family: 'prose', alt: 'prose-split', columns: { base: 1, lg: 12 }, spacing: 'py-16 md:py-24', typography: 'large display heading (text-4xl md:text-5xl), lead paragraph text-xl, body text-base', recipe: 'type-led: a wide heading spanning 7 of 12 columns and the text in a narrower column offset to the right; a thin rule or an oversized numeral from the design tokens as the visual accent. No image frame at all.' },
  'statement-pair': { family: 'statement', alt: 'prose-editorial', columns: { base: 1, md: 2 }, spacing: 'py-16 md:py-24', typography: 'two large labelled statements (eyebrow with its own label), text-2xl md:text-3xl, tight leading', recipe: 'two panels side by side from md on a quiet tinted background from the tokens; each has an eyebrow label, one statement in large type and nothing else. No icons in circles, no cards inside cards.' },
  'editorial-split': { family: 'profile', alt: 'profile-statement', columns: { base: 1, lg: 12 }, spacing: 'py-16 md:py-24', typography: 'name in display type, role as an uppercase eyebrow, text in body size', recipe: 'a large portrait (aspect-[4/5], object-cover object-top, 5/12 of the width) next to the name, the role, a short text and any further attributes as a plain list; further records below as a compact row of name + role. The portrait never exceeds the viewport height.' },
  'profile-statement': { family: 'profile', alt: 'name-list', columns: { base: 1, lg: 12 }, spacing: 'py-16 md:py-24', typography: 'name in display type, role as an eyebrow, text in body size', recipe: 'type-led profile without a portrait: the name very large, the role as an eyebrow, the text beside or below in a narrow column and a vertical rule as the accent. No empty picture frame, no initials in a circle.' },
  'portrait-grid': { family: 'people', alt: 'name-list', columns: { base: 1, sm: 2, lg: 3 }, spacing: 'py-16 md:py-24', typography: 'name text-xl semibold, role as an uppercase eyebrow, one line in muted text', recipe: 'a grid of named records: portrait aspect-[4/5] object-cover object-top, name, role, one line of text. Only records with a real portrait get a frame.' },
  'name-list': { family: 'people', alt: 'portrait-grid', columns: { base: 1, md: 2 }, spacing: 'py-16 md:py-24', typography: 'a definition-style list: name in large type, role beside or under it', recipe: 'a typographic list without portraits: each record on one row with a divider line, name left in large type, role right (stacked below md). No image frames.' },
  'metrics-strip': { family: 'figures', alt: 'metrics-editorial', columns: { base: 2, md: 3, lg: 4 }, spacing: 'py-12 md:py-16', typography: 'figure text-4xl md:text-6xl tabular-nums semibold; label small muted uppercase; source and date text-xs', recipe: 'one horizontal band on a tinted or inverted background from the tokens: figures in a row (2 columns on mobile, up to 4 on lg), separated by thin vertical dividers, not boxes. Under every figure: its label, "Source, date" in text-xs with the source linked. Only figures that exist in the records.' },
  'metrics-editorial': { family: 'figures', alt: 'metrics-strip', columns: { base: 1, lg: 12 }, spacing: 'py-16 md:py-24', typography: 'a lead sentence in large type, figures in display size beside it', recipe: 'a heading and a lead sentence on the left (5/12); the figures stacked on the right as large numbers with their label and source underneath, each separated by a horizontal rule.' },
  'project-cards': { family: 'cards', alt: 'editorial-list', columns: { base: 1, md: 2, lg: 3 }, spacing: 'py-16 md:py-24', typography: 'title text-lg semibold, description text-sm muted, meta in text-xs uppercase', recipe: 'cards for records that have a title, a description and a few attributes: eyebrow, title, two-line description, then the attributes as a small meta list and a "Source" link. A card has an image only when the record has its own real picture; otherwise the card is text-only, never with a blank frame.' },
  'editorial-list': { family: 'list', alt: 'project-cards', columns: { base: 1, lg: 12 }, spacing: 'py-16 md:py-24', typography: 'title text-lg, attributes muted, dates in tabular figures', recipe: 'a ruled list, one entry per row: the date in a narrow left column when there is one, the title as a link, the other attributes underneath. No cards, no shadows.' },
  'ruled-table': { family: 'list', alt: 'editorial-list', columns: { base: 1, md: 12 }, spacing: 'py-16 md:py-24', typography: 'title text-lg, other attributes in text-xs uppercase', recipe: 'a ruled table-like list: the title and each of the record\'s attributes as a column from md (stacked on mobile), each row ending with its source link.' },
  'year-led-list': { family: 'recognition', alt: 'compact-row', columns: { base: 1, md: 2 }, spacing: 'py-16 md:py-24', typography: 'year in display size, title text-xl semibold, other attributes muted', recipe: 'each record as a row: the year very large on the left, the title and its other attributes on the right, thin dividers between rows. Newest first.' },
  'compact-row': { family: 'recognition', alt: 'year-led-list', columns: { base: 1, sm: 2, lg: 4 }, spacing: 'py-12 md:py-16', typography: 'name in semibold, body in muted small text', recipe: 'a compact row of short records: the name (and any grade or rank), who stated it and the year, divided by hairlines. No logos unless real logo files exist.' },
  'image-gallery': { family: 'gallery', alt: 'image-led-split', columns: { base: 1, sm: 2, lg: 3 }, spacing: 'py-16 md:py-24', typography: 'caption text-sm; name text-lg semibold', recipe: 'an image-led gallery with deliberately varied tiles (one wide aspect-[16/9] tile spanning two columns, the others aspect-[4/3]); each tile has the record\'s name and one line below it. Every tile is a real, relevant photograph; a record without one is listed in the text column instead.' },
  'image-led-split': { family: 'gallery', alt: 'text-columns', columns: { base: 1, lg: 2 }, spacing: 'py-16 md:py-24', typography: 'heading display; names text-lg semibold; descriptions body', recipe: 'a large photograph (aspect-[4/3] or 16/9) on one side and the list of records with their attributes on the other.' },
  'text-columns': { family: 'list', alt: 'editorial-list', columns: { base: 1, md: 2, lg: 3 }, spacing: 'py-16 md:py-24', typography: 'name text-lg semibold, description body muted', recipe: 'records as text in balanced columns separated by hairlines; the name in semibold, its attributes underneath. No image frames, no icons in circles.' },
  'attribute-rows': { family: 'list', alt: 'editorial-list', columns: { base: 1, sm: 2, lg: 3 }, spacing: 'py-16 md:py-24', typography: 'name text-lg semibold; other attributes as text-xs uppercase', recipe: 'structured rows: the record\'s name and its attributes (place, type, area ...) in rows or a three-column grid with hairlines. Logos only when a real logo file is given; otherwise the name is set in type.' },
  timeline: { family: 'timeline', alt: 'editorial-list', columns: { base: 1, md: 12 }, spacing: 'py-16 md:py-24', typography: 'year in display size, event text body', recipe: 'a vertical timeline in chronological order: a continuous line, each real, dated record with its date large on one side and its text on the other, alternating sides from md. Only the dated records; never an entry to fill a gap.' },
  'two-column-list': { family: 'list', alt: 'text-columns', columns: { base: 1, md: 2 }, spacing: 'py-16 md:py-24', typography: 'name text-lg semibold, details muted', recipe: 'a two-column ruled list of short records with their details; a row is a name, a short line and its link.' },
  'key-value-panel': { family: 'contact', alt: 'text-columns', columns: { base: 1, md: 2 }, spacing: 'py-16 md:py-24', typography: 'labels uppercase text-xs; values text-lg', recipe: 'a few label-value pairs as a two-column panel, next to the page\'s form or map when it has one; values exactly as researched, links with tel: and mailto: where the value is a number or an address.' }
};


/**
 * Shape features of a group of records: { n, text (average characters of a record's text), numeric (share carrying a number), dated (share with a date or year),
 * named (share with a name field), person (share that are person-like: a name with another short attribute or a portrait, and no number), pictures (share with a picture), attrs (average number of stated attributes) }. Each fit returns a score (0 = does not suit).
 */
const FITS = {
  'prose-split': (f) => (f.n <= 3 && f.text >= 120 && f.pictures > 0 ? 3 : 0),
  'prose-editorial': (f) => (f.n <= 3 && f.text >= 120 && f.pictures === 0 ? 3 : 0),
  'statement-pair': (f) => (f.n === 2 && f.text >= 40 && f.text <= 260 && f.numeric === 0 ? 2.6 : 0),
  'editorial-split': (f) => (f.n === 1 && f.person >= 0.5 && f.pictures > 0 ? 3.6 : 0),
  'profile-statement': (f) => (f.n === 1 && f.person >= 0.5 && f.pictures === 0 ? 3.2 : 0),
  'portrait-grid': (f) => (f.n >= 2 && f.person >= 0.6 && f.pictures >= 0.5 ? 3.4 : 0),
  'name-list': (f) => (f.n >= 2 && f.person >= 0.6 && f.pictures < 0.5 ? 3 : 0),
  'metrics-strip': (f) => (f.named < 0.5 && f.numeric >= 0.6 && f.n >= 2 && f.n <= 8 ? 4 : (f.named < 0.5 && f.numeric >= 0.6 && f.n === 1 ? 2 : 0)),
  'metrics-editorial': (f) => (f.named < 0.5 && f.numeric >= 0.6 && f.n > 8 ? 3 : 0),
  timeline: (f) => (f.dated >= 0.6 && f.n >= 3 && f.text >= 25 ? 3.8 : 0),
  'year-led-list': (f) => (f.dated >= 0.6 && f.n >= 1 && f.text < 25 + 60 ? 2.9 : 0),
  'image-gallery': (f) => (f.pictures >= 0.6 && f.n >= 3 ? 3.5 : 0),
  'image-led-split': (f) => (f.pictures > 0 && (f.pictures < 0.6 || f.n <= 2) && f.n >= 1 && f.person < 0.5 ? 2.8 : 0),
  'ruled-table': (f) => (f.attrs >= 3 && f.n >= 2 && f.text < 160 ? 2.7 : 0),
  'project-cards': (f) => (f.n >= 2 && f.n <= 12 && f.attrs >= 2 && f.text >= 40 ? 2.2 : 0),
  'compact-row': (f) => (f.n >= 3 && f.text < 70 && f.numeric < 0.3 && f.dated < 0.3 ? 2.2 : 0),
  'attribute-rows': (f) => (f.n >= 2 && f.attrs >= 2 && f.text < 120 ? 2 : 0),
  'key-value-panel': (f) => (f.n >= 1 && f.n <= 6 && f.text < 70 && f.attrs <= 2 ? 1.6 : 0),
  'two-column-list': (f) => (f.n >= 4 && f.text < 120 ? 1.8 : 0),
  'text-columns': (f) => (f.n >= 3 && f.pictures === 0 ? 1.7 : 0),
  'editorial-list': (f) => (f.n >= 2 ? 1.5 : 0.5)
};
for (const [id, fit] of Object.entries(FITS)) if (LAYOUTS[id]) LAYOUTS[id].fit = fit;

/** The layout whose declared shape suits the group best; `avoid` (the neighbouring layouts) is a tie-breaker, never a reason to pick a poor fit. */
function bestFor(features, { avoid = [], allowed = null } = {}) {
  const scored = Object.entries(LAYOUTS).filter(([id, layout]) => layout.fit && (!allowed || allowed.includes(id))).map(([id, layout]) => ({ id, score: layout.fit(features) - (avoid.includes(id) ? 0.9 : 0) - (avoid.some((other) => LAYOUTS[other]?.family === layout.family) ? 0.3 : 0) })).sort((a, b) => b.score - a.score);
  return scored[0]?.score > 0 ? scored[0].id : 'editorial-list';
}
/** The list a model chooses from: id, what shape of content it suits, how it is built. */
const describeAll = () => Object.entries(LAYOUTS).map(([id, layout]) => `- ${id}: ${layout.recipe.split('. ')[0].slice(0, 220)}`).join('\n');

const DESIGN_BRIEF = 'DESIGN QUALITY (a professionally designed website that fits its subject, not a dashboard): a strong opening with large editorial typography; clear separation between sections (alternate the plain background, a tinted band and an inverted band from the design tokens); consistent vertical rhythm (the spacing given for each section); generous whitespace and a readable measure (max 65ch for text); a clear hierarchy (eyebrow, display heading, lead, body); alignment on one grid. Vary the arrangement from section to section: never the same three-column card grid twice in a row, never a card around a paragraph, no icons in circles as decoration, no generic gradients, no empty image frames, no oversized heading over thin content. Images keep their aspect ratio (object-cover with a sensible object-position, object-top for portraits) and are only used where they show what the section is about.';

const get = (id) => LAYOUTS[id] || null;
const recipeOf = (id) => LAYOUTS[id]?.recipe || '';

module.exports = { LAYOUTS, FITS, DESIGN_BRIEF, get, recipeOf, bestFor, describeAll };
