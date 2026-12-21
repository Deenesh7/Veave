/**
 * The content a library template is filled with. The website's own content comes first (its team, products, testimonials and projects
 * read from the page code; the heading and text of its About, Services, FAQ, Contact and Intro sections; its email, phone, address and
 * video links); whatever the site does not have is the category's sample content (defaults.js). Nothing here writes a file.
 */
const { extractSections } = require('../templatePageService');
const transform = require('../templateSectionTransform');
const defaults = require('./defaults');
const { needsOf, embedOf } = require('./dsl');

const FAMILY = new Set(['team', 'products', 'testimonials', 'portfolio']);
const NAME_HINT = { about: /about|story|who we are|mission|our history/i, services: /service|what we (?:do|offer)|offering/i, faqs: /faq|question/i, contact: /contact|reach|get in touch/i, intro: /hero|intro|welcome|banner|home/i, videos: /video|watch|film/i };
const squash = (text) => String(text || '').replace(/<[^>]+>/g, ' ').replace(/\{[^}]*\}/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const pageFiles = (files) => files.filter((file) => /^src\/pages\/.+\.jsx$/.test(file.path) && typeof file.content === 'string');

/** The cards of the site's own team / products / testimonials / portfolio section: [{ title, sub, text, price, image, quote }]. */
function recordsFromSite(files, category) {
  if (!FAMILY.has(category)) return [];
  for (const file of pageFiles(files)) {
    let sections;
    try { sections = extractSections(file.content, { withRanges: true }); } catch { continue; }
    for (const item of sections.filter((entry) => entry.kind === 'section' || entry.kind === 'component')) {
      try {
        const analysis = transform.analyse(files, { componentPath: file.path }, { ...item, end: item.end ?? undefined }, {});
        if (!analysis.ok || analysis.family !== category) continue;
        const records = transform.previewRecords(analysis);
        if (records.length < 2) continue;
        return records.map((record) => {
          const longest = [...(record.texts || [])].sort((a, b) => b.length - a.length)[0] || '';
          const base = { title: record.name || '', sub: record.role || '', image: record.image || '', imageAlt: record.alt || '' };
          if (category === 'testimonials') return { ...base, quote: longest, text: longest };
          return { ...base, text: record.texts?.[0] || '', price: record.price || '', cta: record.linkLabel || '', fromSite: true };
        }).filter((record) => record.title || record.quote || record.image).map((record) => ({ ...record, fromSite: true }));
      } catch { /* a section that cannot be read is skipped */ }
    }
  }
  return [];
}

/** The heading, paragraphs and heading+paragraph pairs of the site's own section of that kind (plain JSX text only). */
function textFromSite(files, category) {
  const hint = NAME_HINT[category];
  if (!hint) return null;
  for (const file of pageFiles(files)) {
    let sections;
    try { sections = extractSections(file.content, { withRanges: true }); } catch { continue; }
    for (const item of sections) {
      if (item.kind !== 'section' || !hint.test(`${item.name} ${item.domId || ''}`) || item.end === null || item.end === undefined) continue;
      const body = file.content.slice(item.index, item.end);
      const heading = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(body);
      const paragraphs = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => squash(m[1])).filter((t) => t.length > 20);
      const pairs = [...body.matchAll(/<h[3-5]\b[^>]*>([\s\S]*?)<\/h[3-5]>\s*<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => ({ title: squash(m[1]), text: squash(m[2]) })).filter((p) => p.title && p.text && !/\{/.test(p.title));
      const got = { heading: heading ? squash(heading[1]) : '', text: paragraphs[0] || '', text2: paragraphs[1] || '', items: pairs };
      if (got.heading || got.text || got.items.length) return got;
    }
  }
  return null;
}

/** Contact details and video links written in the site's files. */
function factsFromSite(files) {
  const all = files.filter((file) => typeof file.content === 'string' && /^src\//.test(file.path)).map((file) => file.content).join('\n');
  const grab = (key) => (new RegExp(`\\b${key}\\s*:\\s*(['"\`])([^'"\`\\n]{4,160})\\1`, 'i').exec(all) || [])[2] || '';
  const email = grab('email') || (/[\w.+-]+@[\w-]+\.[\w.-]+/.exec(all) || [])[0] || '';
  const phone = grab('phone') || grab('tel');
  const address = grab('address');
  const videos = [...new Set([...all.matchAll(/https?:\/\/[^\s"'`)<>]+/g)].map((m) => m[0]).filter((url) => embedOf(url) || /\.(?:mp4|webm|mov)(?:\?|$)/i.test(url)))];
  return { email, phone, address, videos };
}

const phoneHref = (phone) => String(phone || '').replace(/[^\d+]/g, '');

/**
 * The content of one template: { content, fromSite } where fromSite names what came from the website. Pictures still named as tokens
 * ('scene:2', 'avatar:1') are the places the library, AI or the painted pictures fill next (see slotsOf).
 */
function buildContent(template, { site = {}, files = [] }) {
  const category = template.category;
  const content = defaults.defaultContent(category, site);
  const fromSite = { items: 0, text: false, contact: false, videos: 0 };
  const own = recordsFromSite(files, category);
  const written = textFromSite(files, category);
  if (written) {
    if (written.heading) { content.heading = written.heading; fromSite.text = true; }
    if (written.text) { content.text = written.text; fromSite.text = true; }
    if (written.text2) content.text2 = written.text2;
  }
  if (category === 'contact' || category === 'intro') {
    const facts = factsFromSite(files);
    if (facts.email) { content.email = facts.email; fromSite.contact = true; }
    if (facts.phone) { content.phone = facts.phone; fromSite.contact = true; }
    if (facts.address) { content.address = facts.address; content.addressIsReal = true; fromSite.contact = true; }
  }
  content.phoneHref = phoneHref(content.phone);
  const sampleItems = content.items;
  let items = sampleItems;
  if (own.length) { items = own; fromSite.items = own.length; }
  else if (written?.items.length >= 2 && ['about', 'services', 'faqs'].includes(category)) {
    items = written.items.map((entry, i) => ({ ...(sampleItems[i % sampleItems.length] || {}), ...entry, fromSite: true }));
    fromSite.items = written.items.length;
  }
  const need = needsOf(template, items.length);
  const wanted = need.cards;
  // Own cards first, then sample cards for the places that remain (never repeating an own card).
  const filler = sampleItems.filter(() => true);
  let list = items.slice(0, wanted);
  for (let i = list.length; i < wanted; i += 1) list.push({ ...filler[i % filler.length] });
  list = list.map((item, i) => {
    const next = { ...item };
    if (!template.cardPics) delete next.image;
    else if (!next.image) next.image = `${category === 'team' || category === 'testimonials' ? 'avatar' : 'scene'}:${i}`;
    return next;
  });
  content.items = list;
  content.pictures = Array.from({ length: need.pictures }, (_, i) => ({ src: `scene:${i + (category === 'intro' ? 0 : 3)}`, alt: '' }));
  const own_videos = factsFromSite(files).videos;
  content.videos = Array.from({ length: need.videos }, (_, i) => own_videos[i] || '');
  if (template.cardVideos) { const urls = own_videos; list.forEach((item, i) => { item.video = urls[i] || ''; }); fromSite.videos = Math.min(urls.length, list.length); }
  return { content, fromSite, need };
}

/** The picture places of a built content that are still tokens: [{ get, set, subject, kind }]. */
function slotsOf(content, template) {
  const slots = [];
  content.pictures.forEach((picture, i) => { if (defaults.kindOf(picture.src)) slots.push({ kind: 'top', set: (src, alt) => { picture.src = src; picture.alt = alt || picture.alt; }, subject: `${content.heading || template.categoryName}`, index: i }); });
  content.items.forEach((item, i) => { if (defaults.kindOf(item.image)) slots.push({ kind: 'item', set: (src, alt) => { item.image = src; if (alt) item.imageAlt = alt; }, subject: item.title || item.quote || template.categoryName, index: i }); });
  return slots;
}

module.exports = { buildContent, slotsOf, recordsFromSite, textFromSite, factsFromSite, FAMILY };
