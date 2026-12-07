/**
 * Turns an APPROVED website plan into what the existing generation pipeline (jobManager + the deep section-by-section writer) already
 * understands. No second generator: this only prepares inputs.
 *
 *   compositionPlan  pages and sections, with a layout chosen from each section's content and pictures
 *   sourceBySection  the extracted PDF content of each section, word for word, in document order
 *   entityLocal      the PDF pictures the plan placed (and the logo), processed for their section by the existing image processor,
 *                    with the files to add to the project
 *   deepPlan         no tracked requirements (the plan already maps every piece of content to a section)
 *   tokens           the palette of the approved design plan
 *
 * verifyContent() checks the written website against the extracted content afterwards.
 */
const TemplateDocument = require('../../models/TemplateDocument');
const store = require('../templateSites/documents/documentStore');
const contentIndex = require('./contentIndex');
const validator = require('./planValidator');
const logger = require('../../utils/logger');

const MAX_SOURCE_CHARS = Number.parseInt(process.env.DOCPROJECT_SECTION_SOURCE_CHARS, 10) || 9000;
const MAX_GALLERY = 9;

const slug = (value, fallback = 'section') => String(value || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || fallback;
const words = (text) => (String(text || '').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;
const route = (page, home) => (page.slug === 'home' || page === home ? '/' : `/${page.slug}`);

/* ------------------------------------------------------------------ source text ------------------------------------------------------------------ */

function describe(item) {
  const note = item.flags.includes('needs-review') ? ' [UNVERIFIED: hard to read in the PDF; quote only if the wording is clear]' : '';
  if (item.type === 'heading') return `${'#'.repeat(Math.min(4, Math.max(2, (item.level || 2) + 1)))} ${item.text}${note}`;
  if (item.type === 'table') return `TABLE:\n${(item.rows || []).map((row, i) => `| ${row.join(' | ')} |${i === 0 ? `\n| ${row.map(() => '---').join(' | ')} |` : ''}`).join('\n')}`;
  if (item.listItems?.length) return `LIST:\n${item.listItems.map((entry) => `- ${entry}`).join('\n')}`;
  if (item.type === 'stat') return `STAT: ${item.text}`;
  if (item.type === 'link') return `LINK: ${item.text}${item.url && !item.text.includes(item.url) ? ` -> ${item.url}` : ''}`;
  if (item.type === 'chart' || item.type === 'diagram') return `${item.type.toUpperCase()} (data): ${item.text}`;
  return `${item.text}${note}`;
}

/** One block of source text per piece (a section with a lot of content is cut at item boundaries). */
function pieces(items) {
  const out = [];
  let current = [];
  let size = 0;
  for (const item of items) {
    const line = describe(item);
    if (current.length && size + line.length > MAX_SOURCE_CHARS) { out.push(current); current = []; size = 0; }
    current.push({ item, line });
    size += line.length;
  }
  if (current.length) out.push(current);
  return out.length ? out : [[]];
}

/* ------------------------------------------------------------------ layouts ------------------------------------------------------------------ */

function layoutFor(section, count, { first, home }) {
  const type = section.type;
  if (type === 'contact') return 'contact-split';
  if (type === 'faq') return 'faq-list';
  if (type === 'stats') return 'statistics';
  if (type === 'timeline') return 'timeline';
  if (type === 'cta' || type === 'banner') return 'cta-band';
  if (type === 'gallery' || count >= 5) return 'gallery';
  if (type === 'hero' || (first && type === 'intro')) return count ? (home ? 'split-hero' : 'full-width-hero') : 'page-intro';
  if (count === 0) return type === 'cards' || type === 'features' || type === 'team' ? 'three-column-cards' : (type === 'table' || type === 'list' || type === 'links' ? 'text-block' : 'text-block');
  if (count === 1) {
    if (type === 'team') return 'profile';
    if (type === 'cards' || type === 'features') return 'editorial-image-right';
    return section.imagePlacement === 'left' ? 'editorial-image-left' : 'editorial-image-right';
  }
  if (type === 'cards' || type === 'features' || type === 'team' || type === 'list') return 'three-column-cards';
  return 'alternating-editorial';
}

const wordsKey = (wordCount) => (wordCount > 320 ? 'long' : wordCount > 170 ? 'medium' : wordCount > 70 ? 'short' : 'brief');

/* ------------------------------------------------------------------ pictures ------------------------------------------------------------------ */

async function loadImages(index, imageIds) {
  const wanted = new Set(imageIds);
  const docs = await TemplateDocument.find({ _id: { $in: index.documents.map((doc) => doc.id) } }).select('images').lean();
  const byDoc = new Map(docs.map((doc) => [String(doc._id), doc]));
  const loaded = new Map();
  for (const id of wanted) {
    const record = index.images.get(id);
    if (!record) continue;
    const doc = byDoc.get(index.documents.find((entry) => entry.index === record.doc)?.id);
    const stored = (doc?.images || []).find((image) => image.id === record.local);
    if (!stored?.fileId) continue;
    try { loaded.set(id, { buffer: await store.read(stored.fileId), record }); } catch (error) { logger.warn(`PDF picture ${id} could not be read: ${error.message}`); }
  }
  return loaded;
}

/** The picture at its own size, as one web-ready file (used when it is too small for the frame of its section). */
async function nativeResult(buffer) {
  const sharp = require('sharp');
  const { generateVariants } = require('../ai/images/processing/responsive');
  const { data, info } = await sharp(buffer).rotate().raw().toBuffer({ resolveWithObject: true });
  const output = await generateVariants({ raw: data, info, id: 'tmp', sizes: `${info.width}px`, format: 'webp', quality: 88, keepAlpha: info.channels === 4 });
  return { variants: output.variants, main: output.main, sizes: output.sizes, strategy: 'pad', objectPosition: '50% 50%', background: null, target: { priority: false, role: 'photo', layout: null }, summary: { note: 'kept at its own size' }, rating: { level: 'ok' }, issues: [] };
}

/** The PDF pictures the plan placed, processed for the frame of their section by the same image processor the rest of Veave uses. */
async function buildAssets({ plan, index, siteName, sections, deps = {} }) {
  const imageResearch = deps.imageResearch || require('../ai/research/imageResearch');
  const processing = deps.processing || require('../ai/images/processing');
  const placements = new Map();
  for (const { section, page, route: pageRoute, layout, key } of sections) for (const imageId of section.imageIds) if (!placements.has(imageId)) placements.set(imageId, { section, page, route: pageRoute, layout, key });
  const logo = plan.design?.logoImageId || null;
  const ids = [...new Set([...placements.keys(), ...(logo ? [logo] : [])])];
  const loaded = await loadImages(index, ids);
  const assets = [];
  const files = [];
  const rejected = [];
  let n = 0;
  for (const id of ids) {
    const got = loaded.get(id);
    if (!got) { rejected.push({ imageId: id, reason: 'the picture file could not be read' }); continue; }
    const place = placements.get(id);
    const isLogo = id === logo && !place;
    const record = got.record;
    const alt = record.alt || record.caption || record.description || (isLogo ? `${siteName} logo` : `${place?.section.heading || 'Picture'}`);
    const approvedFor = isLogo ? 'logo' : (place.layout === 'split-hero' || place.layout === 'full-width-hero' ? 'hero' : 'gallery');
    const record0 = { id, title: alt, alt, origin: 'upload', verification: 'official', category: isLogo ? 'logo' : 'feature', hash: record.hash || '', url: `pdf:${id}`, sourcePage: `${index.documents[record.doc - 1]?.format === 'pptx' ? 'slide' : 'PDF page'} ${record.pages[0] ?? '?'}`, sourceHost: 'uploaded PDF', relevance: 1, license: { detail: 'Provided by the owner in the uploaded PDF', status: 'owner' } };
    try {
      let result;
      let native = false;
      try {
        result = await processing.processImage({ buffer: got.buffer, id: 'tmp', layout: isLogo ? null : place.layout, approvedFor, strategy: isLogo ? 'pad' : 'auto', role: isLogo ? 'logo' : null });
        if (result.rating?.level === 'rejected') result = null;
      } catch { result = null; }
      // A picture the processor will not stretch to the section's frame (a small one) is still the owner's picture: it is kept at its own size.
      if (!result) { result = await nativeResult(got.buffer); native = true; }
      n += 1;
      const built = imageResearch.assetFromProcessed({ record: record0, result, section: approvedFor, organisation: siteName || 'Website', index: n });
      if (built.rejected) { rejected.push({ imageId: id, reason: built.rejected }); n -= 1; continue; }
      Object.assign(built.asset, {
        entity: '', entityType: 'document', pictureKind: isLogo ? 'logo' : 'photo', provider: 'uploaded PDF', sourceUrl: `pdf:${id}`,
        page: place?.page.title || null, route: place?.route || null, section: place?.section.heading || null, sectionId: place ? place.key.split('/')[1] : null, sectionLayout: place?.layout || null,
        pdfImageId: id, hero: !isLogo && approvedFor === 'hero', nativeSize: native
      });
      assets.push(built.asset); files.push(...built.files);
    } catch (error) { n = Math.max(0, n); rejected.push({ imageId: id, reason: String(error.message).slice(0, 160) }); }
  }
  return { assets, files, rejected };
}

/* ------------------------------------------------------------------ the build ------------------------------------------------------------------ */

const clip = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The one-line request stored on the job (the real input is the approved plan and the document content). */
function briefOf(project) {
  const plan = project.approvedPlan;
  const name = clip(plan?.overview?.name || project.title, 80);
  return `Build the website "${name}" from the owner's uploaded document(s) following the approved plan (${(plan?.pages || []).length} pages).${project.approvedInstructions ? ` ${clip(project.approvedInstructions, 600)}` : ''}`;
}

/**
 * @param {object} project  the DocumentProject (its approvedPlan and approvedInstructions are used, never the live plan)
 * @param {object} index    contentIndex.build(project._id)
 * @returns the inputs for jobManager, plus `report` for the owner
 */
async function build({ project, index, deps = {} }) {
  const plan = project.approvedPlan;
  if (!plan?.pages?.length) throw Object.assign(new Error('There is no approved plan to build from.'), { code: 'NO_PLAN' });
  const siteName = clip(plan.overview?.name || project.title, 80);
  const home = plan.pages.find((page) => page.slug === 'home') || plan.pages[0];
  const orderOf = new Map(index.order.map((id, position) => [id, position]));

  const pages = [];
  const sourceBySection = {};
  const sourceChecks = {};
  const flat = [];
  const usedPageIds = new Set();
  for (const page of plan.pages) {
    let pageId = slug(page.slug === 'home' ? 'home' : page.title, 'page');
    while (usedPageIds.has(pageId)) pageId = `${pageId}-2`;
    usedPageIds.add(pageId);
    const pageRoute = route(page, home);
    const sections = [];
    const usedSection = new Set();
    page.sections.forEach((section, sectionIndex) => {
      const items = section.sourceItemIds.map((id) => index.items.get(id)).filter(Boolean).sort((a, b) => orderOf.get(a.id) - orderOf.get(b.id));
      const parts = pieces(items);
      const imageChunks = [];
      for (let i = 0; i < section.imageIds.length; i += MAX_GALLERY) imageChunks.push(section.imageIds.slice(i, i + MAX_GALLERY));
      const count = Math.max(parts.length, imageChunks.length, 1);
      for (let part = 0; part < count; part += 1) {
        let id = slug(`${section.heading || section.type}${part ? `-${part + 1}` : ''}`, `section-${sectionIndex + 1}`);
        while (usedSection.has(id)) id = `${id}-${usedSection.size}`;
        usedSection.add(id);
        const own = parts[part] || [];
        const imageIds = imageChunks[part] || [];
        const first = sections.length === 0;
        const layout = layoutFor({ ...section, imageIds }, imageIds.length, { first, home: page === home });
        const sourceWords = own.reduce((sum, entry) => sum + words(entry.line), 0) + (part === 0 ? section.aiSuggestions.reduce((sum, line) => sum + words(line), 0) : 0);
        const heading = section.heading ? (part ? `${section.heading} (${part + 1})` : section.heading) : '';
        const facts = own.map((entry) => entry.item).filter((item) => ['heading', 'paragraph', 'list', 'stat'].includes(item.type)).slice(0, 8).map((item) => clip(item.listItems?.[0] || item.text, 200));
        const key = `${pageId}/${id}`;
        const planSection = {
          id, purpose: clip(section.purpose || heading || section.type, 200), eyebrow: '', heading: clip(heading, 100), summary: clip(section.contentNote || section.purpose, 420), facts, factIds: [],
          words: wordsKey(sourceWords), layout, spacing: layout.includes('hero') ? 'hero' : (layout === 'cta-band' || layout === 'statistics' ? 'compact' : 'major'), images: [], imageShortfall: 0, order: sections.length + 1,
          requirementIds: [], documentBound: true, minWords: Math.max(6, Math.round(sourceWords * 0.55)), sourceWords
        };
        sections.push(planSection);
        flat.push({ section: { ...section, imageIds, heading }, page, route: pageRoute, layout, key });
        const optional = part === 0 && section.aiSuggestions.length ? `\nOPTIONAL WORDING (suggested by the planner, may be used for a headline, a lead line or a button; it is not a source of facts):\n${section.aiSuggestions.map((line) => `- ${line}`).join('\n')}` : '';
        const missing = part === 0 && section.missing.length ? `\nNOT IN THE DOCUMENT (never invent these):\n${section.missing.map((line) => `- ${line}`).join('\n')}` : '';
        const cta = part === 0 && section.cta ? `\nBUTTON: "${section.cta.label}"${section.cta.target ? ` linking to ${section.cta.target}` : ''}` : '';
        const note = section.contentNote ? `\nOWNER'S NOTE FOR THIS SECTION: ${section.contentNote}` : '';
        sourceChecks[key] = own.map((entry) => ({ id: entry.item.id, text: entry.item.text })).filter((entry) => entry.text);
        sourceBySection[key] = `${own.length ? own.map((entry) => `[${index.documents[entry.item.doc - 1]?.format === 'pptx' ? 'slide ' : 'PDF p.'}${entry.item.page}] ${entry.line}`).join('\n\n') : '(no text from the document for this section)'}${optional}${missing}${cta}${note}${count > 1 ? `\n(This is part ${part + 1} of ${count} of the section "${section.heading || section.type}": write only this part.)` : ''}`;
      }
    });
    pages.push({ id: pageId, name: clip(page.title, 40), navLabel: clip(page.navLabel || page.title, 24), inMenu: page.showInNav !== false, route: pageRoute, purpose: clip(page.objective, 200), sections });
  }

  const palette = plan.design?.palette || {};
  const design = plan.design || {};
  const compositionPlan = {
    industry: slug(plan.overview?.category || 'general', 'general').slice(0, 40), audience: clip(plan.overview?.audience, 100), tone: clip(plan.overview?.designDirection, 80), visualDirection: clip(`${plan.overview?.designDirection || ''} ${design.layout || ''}`, 220),
    source: 'document', pages,
    design: {
      name: 'the approved design plan', headings: clip(`${design.typography?.heading || 'a clear heading font'}; body ${design.typography?.body || 'a readable sans-serif'}. ${design.typography?.notes || ''}`, 220),
      shape: clip(`${design.cards || 'rounded cards with fine borders'}. ${design.sections || ''}`, 220), palette: Object.entries(palette).map(([name, value]) => `${name} ${value}`).join(', ') || 'a palette that suits the organisation',
      rhythm: clip(`${design.layout || 'alternate base and tinted bands'}. Header: ${design.header || 'sticky, links to every page'}. Footer: ${design.footer || 'links to every page'}.`, 220), imagery: clip(design.imageTreatment || 'the pictures of the uploaded document, shown whole', 200)
    }
  };

  const built = await buildAssets({ plan, index, siteName, sections: flat, deps });

  const tokens = {};
  if (palette.primary) tokens.primary = palette.primary;
  if (palette.secondary) tokens.secondary = palette.secondary;
  if (palette.background) tokens.bg = palette.background;
  if (palette.surface) tokens.cardBg = palette.surface;
  if (palette.text) tokens.text = palette.text;
  if (palette.accent) tokens.accent = palette.accent;

  const missingInfo = plan.missingInformation.slice(0, 40);
  const promptBlock = [
    'THIS WEBSITE IS BUILT FROM THE OWNER\'S UPLOADED DOCUMENT(S) AND AN APPROVED WEBSITE PLAN. The owner reviewed and approved the pages, sections, content and pictures below. Follow the plan; do not add, remove or rename pages or sections.',
    `WEBSITE: ${siteName}${plan.overview?.tagline ? ` - ${plan.overview.tagline}` : ''}\nPURPOSE: ${plan.overview?.purpose || ''}\nAUDIENCE: ${plan.overview?.audience || ''}`,
    `PAGES (the approved sitemap): ${pages.map((page) => `${page.name} (${page.route})`).join('; ')}`,
    'CONTENT RULES (strict):\n- Every section has its SOURCE CONTENT taken word for word from the document. Present ALL of it: keep every name, number, date, list item and table row exactly as written; you may improve layout and tidy wording but never drop, shorten away, or contradict a fact.\n- Never invent names, statistics, contact details, accreditations, history or any fact not in the document. Where something is marked "not in the document", leave it out.\n- Use ONLY the pictures listed for each section (they come from the document). No stock photos, no remote images, no generated pictures.\n- Tables stay tables (responsive, horizontally scrollable on small screens). Lists stay lists.\n- Navigation lists every page of the approved sitemap; the header, footer, container width and spacing are identical on every page.',
    built.assets.some((asset) => asset.nativeSize) ? `SMALL PICTURES (kept at their own size because they are small; never enlarge them past their width: use max-w-[<width>px] and mx-auto or the column width, whichever is smaller):\n${built.assets.filter((asset) => asset.nativeSize).map((asset) => `- ${asset.publicPath}: ${asset.width}x${asset.height}px`).join('\n')}` : '',
    plan.recommendations?.length ? `RECOMMENDATIONS ACCEPTED BY THE OWNER (not facts):\n${plan.recommendations.map((line) => `- ${line}`).join('\n')}` : '',
    project.approvedInstructions ? `OWNER'S ADDITIONAL INSTRUCTIONS (follow them):\n${project.approvedInstructions}` : ''
  ].filter(Boolean).join('\n\n');

  const brief = briefOf(project);
  return {
    siteName, brief, promptBlock, compositionPlan, sourceBySection, sourceChecks, tokens,
    logo: (() => { const asset = built.assets.find((item) => item.pictureKind === 'logo'); return asset ? { publicPath: asset.publicPath, alt: asset.alt, width: asset.width, height: asset.height, srcset: asset.srcset, sizes: asset.sizes } : null; })(),
    deepPlan: { requirements: [], missingInfo, siteName, category: compositionPlan.industry, source: 'document', mapping: null, gate: { open: [], tasks: [], issues: [] }, layouts: null },
    entityLocal: { assets: built.assets, files: built.files },
    report: { pages: pages.length, sections: pages.reduce((sum, page) => sum + page.sections.length, 0), pictures: built.assets.length, picturesRejected: built.rejected, hash: validator.hashOf(plan, project.approvedInstructions), planRevision: project.approvedPlanRevision }
  };
}

/* ------------------------------------------------------------------ checking the result ------------------------------------------------------------------ */

/** The text a visitor reads in the generated source files (no class names, imports or paths). */
function visibleText(files) {
  const { visibleText: visible } = require('../ai/deep/depthChecks');
  return files.filter((file) => /^src\/.*\.(?:jsx?|tsx?)$/i.test(file.path) && typeof file.content === 'string').map((file) => visible(file.content)).join('\n');
}

/**
 * How much of the extracted content and how many of the pictures are in the finished website. An item counts when most of its words (and
 * all of its numbers) appear in the text of the generated pages. The owner sees which items were not found.
 */
function verifyContent({ files, plan, index }) {
  const match = require('./contentMatch');
  const bag = match.bagOf(visibleText(files));
  const checked = [];
  const missing = [];
  for (const entry of plan.traceability || []) {
    const item = index.items.get(entry.itemId);
    if (!item || !item.covered || item.type === 'link') continue;
    const result = match.check(item.text, bag);
    if (!result.judged) continue;
    checked.push(entry.itemId);
    if (!result.present) missing.push({ itemId: entry.itemId, page: item.page, document: item.doc, type: item.type, found: Math.round(result.found * 100) / 100, text: item.text.slice(0, 120) });
  }
  const source = files.filter((file) => /^src\/.*\.(?:jsx?|tsx?)$/i.test(file.path) && typeof file.content === 'string').map((file) => file.content).join('\n');
  const used = new Set((source.match(/\/assets\/images\/approved-[\w-]+?\.webp/g) || []));
  const expected = new Set([...(plan.imageMap || []).map((entry) => entry.imageId), ...(plan.design?.logoImageId ? [plan.design.logoImageId] : [])]).size;
  return {
    checked: checked.length, present: checked.length - missing.length, ratio: checked.length ? Math.round(((checked.length - missing.length) / checked.length) * 1000) / 1000 : 1, missing: missing.slice(0, 60), missingCount: missing.length,
    pictures: { expected, shown: Math.min(expected, used.size) }
  };
}

module.exports = { build, briefOf, verifyContent, layoutFor, pieces, describe, wordsKey, visibleText };
