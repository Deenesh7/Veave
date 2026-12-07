/**
 * Checks and normalises a website plan, whether the AI wrote it or the owner edited it. The plan only holds ids that point at the extracted
 * content (items and pictures); this module makes sure those ids exist, works out what the plan covers and what it leaves out, and refuses
 * the things the AI is not allowed to make up (contact details and numbers that are not in the documents).
 *
 * The result of validate() is the only thing the rest of the system trusts: derived fields (coverage, traceability, picture map) are always
 * recomputed here and never taken from the input.
 */
const crypto = require('node:crypto');
const { oneLine } = require('./contentIndex');

const MAX_PAGES = 30;
const MAX_SECTIONS = 24;
const SECTION_TYPES = ['hero', 'intro', 'text', 'cards', 'list', 'table', 'stats', 'timeline', 'gallery', 'team', 'faq', 'features', 'split', 'banner', 'cta', 'contact', 'links', 'other'];
const PLACEMENTS = ['left', 'right', 'top', 'background', 'gallery', 'inline', 'none'];
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

const text = (value, max = 400) => oneLine(value, max);
const list = (value, max, each = 300) => (Array.isArray(value) ? value.map((entry) => text(entry, each)).filter(Boolean).slice(0, max) : []);
const unique = (values) => [...new Set(values)];

function slugify(value) {
  return String(value || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

/** Text of the documents the AI is allowed to quote, in a form that makes "is this in the source?" a plain lookup. */
function sourceCorpus(index) {
  const joined = [...index.items.values()].map((item) => item.text).join('\n');
  return { lower: joined.toLowerCase(), digits: joined.replace(/\D+/g, ' '), numbers: new Set((joined.match(/\d[\d,.]*\d|\d/g) || []).map((n) => n.replace(/[,]/g, ''))) };
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi;
const PHONE = /(?:\+?\d[\d\s().-]{6,}\d)/g;
const NUMBER = /\d[\d,.]*\d/g;

/** Contact details and figures in a sentence that cannot be found in the documents. */
function unsupportedFacts(value, corpus) {
  const found = [];
  for (const email of String(value).match(EMAIL) || []) if (!corpus.lower.includes(email.toLowerCase())) found.push(email);
  for (const url of String(value).match(URL) || []) if (!corpus.lower.includes(url.toLowerCase().replace(/^https?:\/\//, '').replace(/[.,;]+$/, ''))) found.push(url);
  for (const phone of String(value).match(PHONE) || []) {
    const digits = phone.replace(/\D+/g, '');
    if (digits.length >= 7 && !corpus.digits.replace(/\s+/g, '').includes(digits)) found.push(phone.trim());
  }
  const rest = String(value).replace(EMAIL, ' ').replace(URL, ' ').replace(PHONE, ' ');
  for (const number of rest.match(NUMBER) || []) {
    const clean = number.replace(/,/g, '').replace(/\.$/, '');
    if (clean.replace(/\D/g, '').length >= 2 && !corpus.numbers.has(clean) && !corpus.lower.includes(number.toLowerCase())) found.push(number);
  }
  return found;
}

function normaliseDesign(design = {}, imageIds, issues) {
  const palette = {};
  for (const key of ['primary', 'secondary', 'accent', 'background', 'text', 'surface']) {
    const value = String(design?.palette?.[key] || '').trim();
    if (!value) continue;
    if (HEX.test(value)) palette[key] = value; else issues.push({ level: 'warn', code: 'bad_colour', path: `design.palette.${key}`, message: `"${value}" is not a hex colour, so it was ignored.` });
  }
  const logo = design?.logoImageId && imageIds.has(design.logoImageId) ? design.logoImageId : null;
  if (design?.logoImageId && !logo) issues.push({ level: 'warn', code: 'unknown_logo', path: 'design.logoImageId', message: 'The logo picture is not one of the pictures found in the documents.' });
  return {
    palette,
    typography: { heading: text(design?.typography?.heading, 80), body: text(design?.typography?.body, 80), notes: text(design?.typography?.notes, 300) },
    layout: text(design?.layout, 500), header: text(design?.header, 500), footer: text(design?.footer, 500), sections: text(design?.sections, 500), cards: text(design?.cards, 400),
    imageTreatment: text(design?.imageTreatment, 400), responsive: text(design?.responsive, 400), logoImageId: logo
  };
}

/**
 * @param {object} raw     the plan as written by the AI or edited by the owner
 * @param {object} index   the content index (contentIndex.build)
 * @returns {{ plan, issues, errors, warnings, approvable, coverage }}
 */
function validate(raw, index) {
  const issues = [];
  const corpus = sourceCorpus(index);
  const input = raw && typeof raw === 'object' ? raw : {};
  const imageIds = new Set(index.images.keys());
  const addIssue = (level, code, pathName, message) => issues.push({ level, code, path: pathName, message });

  const usedPageIds = new Set();
  const usedSlugs = new Set();
  const usedSections = new Set();
  const placedImage = new Map();
  const mapped = new Map(); // itemId -> { pageId, sectionId }

  const overview = {
    name: text(input.overview?.name, 120), tagline: text(input.overview?.tagline, 200), purpose: text(input.overview?.purpose, 600), audience: text(input.overview?.audience, 400),
    category: text(input.overview?.category, 80), designDirection: text(input.overview?.designDirection, 600), organisation: text(input.overview?.organisation, 160)
  };

  const pages = [];
  const rawPages = Array.isArray(input.pages) ? input.pages.slice(0, MAX_PAGES) : [];
  if ((input.pages || []).length > MAX_PAGES) addIssue('warn', 'too_many_pages', 'pages', `Only the first ${MAX_PAGES} pages were kept.`);
  rawPages.forEach((rawPage, pageIndex) => {
    const title = text(rawPage?.title || rawPage?.name, 100) || `Page ${pageIndex + 1}`;
    let slug = slugify(rawPage?.slug || title) || `page-${pageIndex + 1}`;
    while (usedSlugs.has(slug)) slug = `${slug}-${usedSlugs.size + 1}`;
    usedSlugs.add(slug);
    let id = text(rawPage?.id, 60) && !usedPageIds.has(rawPage.id) ? String(rawPage.id).replace(/[^\w-]/g, '') : `page-${slug}`;
    while (usedPageIds.has(id)) id = `${id}-x`;
    usedPageIds.add(id);
    const sections = [];
    const rawSections = Array.isArray(rawPage?.sections) ? rawPage.sections.slice(0, MAX_SECTIONS) : [];
    rawSections.forEach((rawSection, sectionIndex) => {
      const where = `pages[${pageIndex}].sections[${sectionIndex}]`;
      let sid = text(rawSection?.id, 80) ? String(rawSection.id).replace(/[^\w-]/g, '') : `${id}-s${sectionIndex + 1}`;
      while (!sid || usedSections.has(sid)) sid = `${id}-s${sectionIndex + 1}-${usedSections.size}`;
      usedSections.add(sid);
      const heading = text(rawSection?.heading || rawSection?.title, 140);
      const type = SECTION_TYPES.includes(rawSection?.type) ? rawSection.type : 'other';
      const sourceItemIds = [];
      for (const itemId of unique(Array.isArray(rawSection?.sourceItemIds) ? rawSection.sourceItemIds.map(String) : [])) {
        if (!index.items.has(itemId)) { addIssue('warn', 'unknown_item', where, `"${itemId}" is not content from the documents and was removed.`); continue; }
        sourceItemIds.push(itemId);
      }
      const sectionImages = [];
      for (let imageId of unique(Array.isArray(rawSection?.imageIds) ? rawSection.imageIds.map(String) : [])) {
        if (!imageIds.has(imageId)) { addIssue('warn', 'unknown_image', where, `"${imageId}" is not a picture from the documents and was removed.`); continue; }
        const record = index.images.get(imageId);
        if (record.duplicateOf) { addIssue('warn', 'duplicate_image', where, `${imageId} is the same picture as ${record.duplicateOf}; the first copy is used.`); imageId = record.duplicateOf; }
        if (record.unsuitable) addIssue('warn', 'unsuitable_image', where, `${imageId} is used here although ${record.unsuitable}.`);
        if (!sectionImages.includes(imageId)) sectionImages.push(imageId);
      }
      const suggestions = [];
      for (const suggestion of list(rawSection?.aiSuggestions, 8, 500)) {
        const bad = unsupportedFacts(suggestion, corpus);
        if (bad.length) { addIssue('warn', 'unsupported_fact', where, `A suggested line was removed because "${bad[0]}" is not in the documents.`); continue; }
        suggestions.push(suggestion);
      }
      const cta = rawSection?.cta && text(rawSection.cta.label, 60) ? { label: text(rawSection.cta.label, 60), target: text(rawSection.cta.target, 120) } : null;
      const section = {
        id: sid, heading, type, purpose: text(rawSection?.purpose, 400), sourceItemIds, imageIds: sectionImages,
        imagePlacement: PLACEMENTS.includes(rawSection?.imagePlacement) ? rawSection.imagePlacement : (sectionImages.length ? 'right' : 'none'),
        imageNote: text(rawSection?.imageNote, 300), contentNote: text(rawSection?.contentNote, 800), aiSuggestions: suggestions, interactive: list(rawSection?.interactive, 6, 120), cta, missing: list(rawSection?.missing, 8, 300)
      };
      if (!heading) addIssue('warn', 'no_heading', where, 'The section has no heading.');
      if (!sourceItemIds.length && !sectionImages.length) {
        if (suggestions.length || cta) addIssue('warn', 'no_source_content', where, `"${heading || sid}" has no content from the documents; only suggestions written by the AI.`);
        else addIssue('error', 'empty_section', where, `"${heading || sid}" has no content and no picture. Add content or remove the section.`);
      }
      for (const itemId of sourceItemIds) if (!mapped.has(itemId)) mapped.set(itemId, { pageId: id, sectionId: sid });
      for (const imageId of sectionImages) { if (!placedImage.has(imageId)) placedImage.set(imageId, []); placedImage.get(imageId).push({ pageId: id, sectionId: sid }); }
      sections.push(section);
    });
    if (!sections.length) addIssue('error', 'no_sections', `pages[${pageIndex}]`, `The page "${title}" has no sections.`);
    pages.push({ id, title, slug, navLabel: text(rawPage?.navLabel, 40) || title, showInNav: rawPage?.showInNav !== false, objective: text(rawPage?.objective, 500), sections, callsToAction: list(rawPage?.callsToAction, 5, 120) });
  });

  if (!pages.length) addIssue('error', 'no_pages', 'pages', 'The plan has no pages.');
  else if (!pages.some((page) => page.slug === 'home')) {
    const first = pages[0];
    if (!usedSlugs.has('home')) { first.slug = 'home'; addIssue('warn', 'home_assigned', 'pages[0]', `"${first.title}" was made the home page.`); } else addIssue('error', 'no_home', 'pages', 'The plan has no home page.');
  }

  for (const [field, value] of Object.entries(overview)) {
    if (!value) continue;
    const bad = unsupportedFacts(value, corpus);
    if (bad.length && ['purpose', 'audience', 'designDirection', 'tagline'].includes(field)) { overview[field] = ''; addIssue('warn', 'unsupported_fact', `overview.${field}`, `"${bad[0]}" is not in the documents, so this line was removed.`); }
  }
  if (!overview.name) addIssue('error', 'no_name', 'overview.name', 'The website needs a name.');

  const omitted = [];
  for (const entry of Array.isArray(input.omitted) ? input.omitted : []) {
    const itemId = String(entry?.itemId || '');
    if (index.items.has(itemId) && !mapped.has(itemId) && !omitted.some((o) => o.itemId === itemId)) omitted.push({ itemId, reason: text(entry?.reason, 240) || 'left out by the plan' });
  }
  const coverable = [...index.items.values()].filter((item) => item.covered);
  const omittedSet = new Set(omitted.map((o) => o.itemId));
  const unmapped = coverable.filter((item) => !mapped.has(item.id) && !omittedSet.has(item.id)).map((item) => item.id);
  const coverage = {
    totalItems: coverable.length, mapped: coverable.filter((item) => mapped.has(item.id)).length, omitted: omitted.length, unmapped,
    ratio: coverable.length ? Math.round(((coverable.length - unmapped.length) / coverable.length) * 1000) / 1000 : 1
  };
  if (unmapped.length) addIssue('warn', 'unmapped_content', 'coverage', `${unmapped.length} piece(s) of content from the documents are not placed on any page. Add them to a section, or leave them out on purpose.`);

  const design = normaliseDesign(input.design, imageIds, issues);
  const unplacedImages = [];
  for (const image of index.images.values()) {
    if (placedImage.has(image.id) || design.logoImageId === image.id) continue;
    unplacedImages.push({ imageId: image.id, reason: image.unsuitable ? `Not used: ${image.unsuitable}.` : image.duplicateOf ? `Not used: the same picture as ${image.duplicateOf}.` : 'Not placed by the plan.' });
  }
  const reuse = [...placedImage.entries()].filter(([, spots]) => spots.length > 1).map(([imageId]) => imageId);
  for (const imageId of reuse) addIssue('warn', 'image_reused', 'images', `${imageId} appears in more than one section.`);
  if (unplacedImages.some((entry) => !entry.reason.startsWith('Not used:'))) addIssue('warn', 'unplaced_images', 'images', `${unplacedImages.filter((entry) => !entry.reason.startsWith('Not used:')).length} usable picture(s) are not placed.`);

  const traceability = [];
  for (const [itemId, spot] of mapped) {
    const item = index.items.get(itemId);
    traceability.push({ itemId, pdf: { document: item.doc, page: item.page }, pageId: spot.pageId, sectionId: spot.sectionId });
  }
  const imageMap = [];
  for (const [imageId, spots] of placedImage) {
    const image = index.images.get(imageId);
    for (const spot of spots) imageMap.push({ imageId, pdf: { document: image.doc, page: image.pages[0] ?? null }, pageId: spot.pageId, sectionId: spot.sectionId });
  }

  const plan = {
    overview, pages, design,
    missingInformation: list(input.missingInformation, 30, 400), recommendations: list(input.recommendations, 20, 400),
    omitted, unplacedImages, coverage, traceability, imageMap
  };
  const errors = issues.filter((issue) => issue.level === 'error');
  return { plan, issues, errors, warnings: issues.filter((issue) => issue.level === 'warn'), approvable: errors.length === 0, coverage };
}

/** The part of a plan the owner approves. Derived fields are left out so the same plan always has the same hash. */
function canonical(plan, instructions = '') {
  const { coverage, traceability, imageMap, unplacedImages, ...core } = plan || {};
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.keys(value).sort().reduce((out, key) => { out[key] = walk(value[key]); return out; }, {});
    return value;
  };
  return JSON.stringify({ plan: walk(core), instructions: String(instructions || '').trim() });
}
const hashOf = (plan, instructions = '') => crypto.createHash('sha256').update(canonical(plan, instructions)).digest('hex');

module.exports = { validate, hashOf, canonical, slugify, unsupportedFacts, sourceCorpus, SECTION_TYPES, PLACEMENTS, MAX_PAGES, MAX_SECTIONS };
