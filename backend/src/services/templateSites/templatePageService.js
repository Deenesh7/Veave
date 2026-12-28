/**
 * Page management for a template site: add, rename, delete and reorder pages. Each operation changes the three things a page
 * consists of in step (its component file, the <Route> and the navigation data), records a revision, and either completes or leaves
 * the site exactly as it was.
 *
 * Order of work for every change: read the files -> compute the new files -> refuse anything that would break the build ->
 * write the files (only if nobody else changed the project) -> update the page records -> record the revision. If a step after the
 * file write fails, the files are put back.
 */
const TemplatePage = require('../../models/TemplatePage');
const TemplateRevision = require('../../models/TemplateRevision');
const TemplateSite = require('../../models/TemplateSite');
const TemplateGenerationJob = require('../../models/TemplateGenerationJob');
const edit = require('./templateFiles');
const store = require('./siteFileStore');
const { getSite, getPage, cleanName, idOf } = require('./templateSiteService');
const { ConflictError, ValidationError } = require('../../utils/errors');
const logger = require('../../utils/logger');

const MAX_PAGES = Number.parseInt(process.env.TEMPLATE_SITE_MAX_PAGES, 10) || 30;

async function assertNoRunningJob(siteId, pageId = null, exceptJobId = null) {
  // A page is also busy while a job for the whole website runs (it has no pageId but rewrites every page).
  const filter = { siteId, status: { $in: TemplateGenerationJob.ACTIVE_STATUSES }, ...(pageId ? { $or: [{ pageId }, { type: 'site-customize' }] } : {}), ...(exceptJobId ? { jobId: { $ne: exceptJobId } } : {}) };
  const running = await TemplateGenerationJob.findOne(filter).select('type').lean();
  if (running) throw new ConflictError(!pageId ? 'A generation is running for this site. Wait for it to finish or cancel it first.' : running.type === 'site-customize' ? 'The website is being generated. Wait for it to finish or cancel it first.' : 'This page is being regenerated. Wait for it to finish or cancel it first.');
}

/** Computes the new files, validates them, writes them. Returns what the caller needs to finish or undo the change. */
async function changeFiles(site, compute, { expectedRevision, expectedSourceRevision, record = {} } = {}) {
  const { files: before, projectRevision } = await store.readSite(site);
  // The preview was built from an older version of the code: the identity of what was selected may point at something else now.
  // An editor session sends the fingerprint of the code it was built from (its own picture uploads do not change it); the plain
  // project revision is checked only when no fingerprint was sent. The write below is still conditional on the revision just read.
  const resolverChecks = require('./templateTargetResolver');
  if (expectedSourceRevision !== undefined && expectedSourceRevision !== null && expectedSourceRevision !== '') resolverChecks.assertSourceRevision(expectedSourceRevision, store.sourceRevisionOf(before));
  else resolverChecks.assertRevision(expectedRevision, projectRevision);
  const result = compute(before);
  const { changed, previous } = store.diffFiles(before, result.files);
  if (!changed.length) return { before, after: before, changed, previous, written: null, extra: result };
  store.assertNoNewProblems(before, result.files);
  let written;
  try {
    written = await store.writeSite(site, result.files, projectRevision, { kind: 'template_edit', label: result.label || 'Template Studio edit', ...record });
  } catch (error) {
    if (error?.projectFileSyncFailed && error.updatedRevision != null) {
      await store.rollbackSite(site, before, error.updatedRevision).catch(() => {});
    }
    throw error;
  }
  return { before, after: result.files, changed, previous, written, extra: result };
}

async function undoFiles(site, change) {
  if (change?.written == null) return;
  try { await store.rollbackSite(site, change.before, change.written); }
  catch (error) { logger.error(`Could not put the site files back after a failed change (site ${site._id}): ${error.message}`); }
}

async function bumpSite(siteId, set = {}) {
  return TemplateSite.findOneAndUpdate({ _id: siteId }, { $inc: { revision: 1 }, ...(Object.keys(set).length ? { $set: set } : {}) }, { new: true });
}

async function siteRevision(site, user, kind, change, instruction, number) {
  return TemplateRevision.create({ siteId: site._id, pageId: null, userId: idOf(user), number, kind, instruction, files: change.changed, before: change.previous, siteRevision: number });
}

async function reindex(siteId) {
  const pages = await TemplatePage.find({ siteId }).sort({ order: 1, createdAt: 1 });
  const operations = pages.map((page, index) => ({ updateOne: { filter: { _id: page._id, order: { $ne: index } }, update: { $set: { order: index } } } }));
  if (operations.length) await TemplatePage.bulkWrite(operations);
}

function uniqueComponentName(base, pages) {
  const taken = new Set(pages.map((page) => page.componentPath.toLowerCase()));
  let name = base;
  for (let n = 2; taken.has(`src/pages/${name}.jsx`.toLowerCase()); n += 1) name = `${base}${n}`;
  return name;
}

function uniqueRoute(base, pages) {
  const taken = new Set(pages.map((page) => page.route));
  let route = base;
  for (let n = 2; taken.has(route) || route === '/'; n += 1) route = `${base === '/' ? '/page' : base}-${n}`;
  return route;
}

async function addPage({ user, siteId, name, description = '', route = null, exceptJobId = null }) {
  const site = await getSite(user, siteId);
  const pageName = cleanName(name, 'Page name', 60);
  const pages = await TemplatePage.find({ siteId: site._id }).sort({ order: 1 });
  if (pages.length >= MAX_PAGES) throw new ConflictError(`A site can have at most ${MAX_PAGES} pages.`);
  await assertNoRunningJob(site._id, null, exceptJobId);

  let pageRoute;
  if (route) {
    pageRoute = edit.validateRoute(route);
    if (pageRoute === '/' || pages.some((page) => page.route === pageRoute)) throw new ConflictError(`The address ${pageRoute} is already used by another page.`);
  } else {
    const derived = edit.routeFor(pageName);
    if (derived === '/') throw new ValidationError('The page name needs at least one letter or number to make an address from.');
    pageRoute = uniqueRoute(derived, pages);
  }
  const componentName = uniqueComponentName(edit.componentNameFor(pageName), pages);
  const pageDescription = String(description || '').slice(0, 300);

  const change = await changeFiles(site, (files) => edit.addPage(files, { name: pageName, route: pageRoute, componentName, description: pageDescription }), { record: { kind: 'site_change', label: `Added the page ${pageName}` } });
  let page = null;
  try {
    page = await TemplatePage.create({
      siteId: site._id, userId: site.userId, name: pageName, description: pageDescription, route: pageRoute,
      componentPath: change.extra.componentPath, order: pages.length, currentRevision: 1, revisionCount: 1
    });
    const updatedSite = await bumpSite(site._id);
    await TemplateRevision.create({
      siteId: site._id, pageId: page._id, userId: site.userId, number: 1, kind: 'page-add', instruction: `Added the ${pageName} page`,
      files: change.changed, before: change.previous, siteRevision: updatedSite.revision
    });
    return { page, warnings: change.extra.warnings || [] };
  } catch (error) {
    if (page) await TemplatePage.deleteOne({ _id: page._id }).catch(() => {});
    await undoFiles(site, change);
    if (error?.code === 11000) throw new ConflictError('A page with this address or component already exists.');
    throw error;
  }
}

async function renamePage({ user, siteId, pageId, name, description, route, exceptJobId = null }) {
  const { site, page } = await getPage(user, siteId, pageId);
  await assertNoRunningJob(site._id, page._id, exceptJobId);
  const nextName = name === undefined ? page.name : cleanName(name, 'Page name', 60);
  const nextRoute = route === undefined || route === null || route === page.route ? page.route : edit.validateRoute(route);
  if (nextRoute !== page.route) {
    if (page.route === '/') throw new ConflictError('The home page keeps the "/" address.');
    if (nextRoute === '/' || await TemplatePage.exists({ siteId: site._id, route: nextRoute, _id: { $ne: page._id } })) throw new ConflictError(`The address ${nextRoute} is already used by another page.`);
  }
  const previous = { name: page.name, route: page.route, description: page.description };
  if (!exceptJobId && nextRoute !== page.route) await require('./templateVersionService').snapshotBefore(site, user, `Before changing the address of ${page.name}`, { operation: 'change-route' });
  const change = await changeFiles(site, (files) => edit.renamePage(files, { route: page.route, name: nextName, newRoute: nextRoute !== page.route ? nextRoute : null, componentPath: page.componentPath }), { record: { kind: 'site_change', label: `Renamed the page ${page.name}` } });
  try {
    page.name = nextName;
    page.route = nextRoute;
    if (description !== undefined) page.description = String(description || '').slice(0, 300);
    await page.save();
    if (change.changed.length) {
      const updatedSite = await bumpSite(site._id);
      await siteRevision(site, user, 'page-rename', change, `Renamed ${previous.name} to ${nextName}${nextRoute !== previous.route ? ` (${previous.route} -> ${nextRoute})` : ''}`, updatedSite.revision);
    }
    return { page };
  } catch (error) {
    await TemplatePage.updateOne({ _id: page._id }, { $set: previous }).catch(() => {});
    await undoFiles(site, change);
    if (error?.code === 11000) throw new ConflictError('Another page already uses this address.');
    throw error;
  }
}

async function deletePage({ user, siteId, pageId, exceptJobId = null }) {
  const { site, page } = await getPage(user, siteId, pageId);
  if (page.route === '/') throw new ConflictError('The home page cannot be deleted.');
  const count = await TemplatePage.countDocuments({ siteId: site._id });
  if (count <= 1) throw new ConflictError('A site needs at least one page.');
  await assertNoRunningJob(site._id, page._id, exceptJobId);
  if (!exceptJobId) await require('./templateVersionService').snapshotBefore(site, user, `Before deleting the ${page.name} page`, { operation: 'delete-page' });

  const change = await changeFiles(site, (files) => edit.removePage(files, { route: page.route, componentPath: page.componentPath }), { record: { kind: 'site_change', label: `Removed the page ${page.name}` } });
  try {
    await TemplatePage.deleteOne({ _id: page._id });
    await reindex(site._id);
    const home = await TemplatePage.findOne({ siteId: site._id, route: '/' }) || await TemplatePage.findOne({ siteId: site._id }).sort({ order: 1 });
    const updatedSite = await bumpSite(site._id, String(site.lastPageId) === String(page._id) ? { lastPageId: home?._id || null } : {});
    await siteRevision(site, user, 'page-delete', change, `Deleted the ${page.name} page`, updatedSite.revision);
    // The page's own work goes with it: its edit history, its finished jobs and its place in the pictures' page lists.
    await Promise.all([
      TemplateRevision.deleteMany({ siteId: site._id, pageId: page._id }),
      TemplateGenerationJob.deleteMany({ siteId: site._id, pageId: page._id, status: { $nin: TemplateGenerationJob.ACTIVE_STATUSES } }),
      require('../../models/TemplateAsset').updateMany({ siteId: site._id, pageIds: page._id }, { $pull: { pageIds: page._id } })
    ]).catch((error) => logger.warn(`Cleanup after deleting page ${page._id} was incomplete: ${error.message}`));
    return { deleted: true, retargeted: change.extra.retargeted || [] };
  } catch (error) {
    await TemplatePage.updateOne({ _id: page._id }, { $setOnInsert: page.toObject() }, { upsert: true }).catch(() => {});
    await undoFiles(site, change);
    throw error;
  }
}

async function reorderPages({ user, siteId, pageIds, exceptJobId = null }) {
  const site = await getSite(user, siteId);
  const pages = await TemplatePage.find({ siteId: site._id });
  const wanted = (Array.isArray(pageIds) ? pageIds : []).map(String);
  const existing = pages.map((page) => String(page._id)).sort();
  if (wanted.length !== existing.length || [...new Set(wanted)].sort().join() !== existing.join()) {
    throw new ValidationError('The new order must list every page of the site exactly once.');
  }
  await assertNoRunningJob(site._id, null, exceptJobId);
  const byId = new Map(pages.map((page) => [String(page._id), page]));
  const routes = wanted.map((id) => byId.get(id).route);
  const change = await changeFiles(site, (files) => edit.reorderNav(files, routes), { record: { kind: 'site_change', label: 'Reordered the pages' } });
  const previousOrder = pages.map((page) => [page._id, page.order]);
  try {
    await TemplatePage.bulkWrite(wanted.map((id, index) => ({ updateOne: { filter: { _id: id, siteId: site._id }, update: { $set: { order: index } } } })));
    if (change.changed.length) {
      const updatedSite = await bumpSite(site._id);
      await siteRevision(site, user, 'page-reorder', change, 'Reordered the pages', updatedSite.revision);
    }
    return { pages: await TemplatePage.find({ siteId: site._id }).sort({ order: 1 }) };
  } catch (error) {
    await TemplatePage.bulkWrite(previousOrder.map(([id, order]) => ({ updateOne: { filter: { _id: id }, update: { $set: { order } } } }))).catch(() => {});
    await undoFiles(site, change);
    throw error;
  }
}

async function listPagesFor(site) {
  return TemplatePage.find({ siteId: site._id }).sort({ order: 1, createdAt: 1 });
}

/**
 * A detail page is one sample of a dynamic route (/listings/k-1001 for /listings/:id). When the records were rewritten and that record is
 * gone, the page would open on "not found": it is moved to a record that exists (/listings/mbbs). The router is not touched; only the
 * address the studio opens and tests for the page changes. Returns [{ pageId, from, to }].
 */
async function healSampleRoutes(site, { pages = null, files = null } = {}) {
  const list = pages || await TemplatePage.find({ siteId: site._id });
  if (!list.some((item) => String(item.route || '').split('/').filter(Boolean).length >= 2)) return [];
  const current = files || (await store.readSite(site)).files;
  const moved = [];
  for (const item of list) {
    const to = require('./templateDataContract').sampleRoute(current, item);
    if (!to || list.some((other) => String(other._id) !== String(item._id) && other.route === to)) continue;
    const updated = await TemplatePage.updateOne({ _id: item._id, route: item.route }, { $set: { route: to } });
    if (!updated.modifiedCount) continue;
    logger.info(`Page ${item._id} of site ${site._id}: its sample record is gone, so it now opens ${to} instead of ${item.route}.`);
    moved.push({ pageId: String(item._id), from: item.route, to });
    item.route = to;
  }
  // The menu and the links still point at the record that is gone: they are pointed at the page's own address.
  try {
    const current2 = moved.length || !files ? (await store.readSite(site)).files : files;
    const repair = require('./templateDataContract').repairDetailLinks(current2, list);
    if (repair.fixed.length) {
      const change = await changeFiles(site, (before) => ({ files: require('./templateDataContract').repairDetailLinks(before, list).files }));
      if (change.written != null) {
        await bumpSite(site._id);
        logger.info(`Site ${site._id}: ${repair.fixed.length} link(s) to a missing record were pointed at the page's address (${[...new Set(repair.fixed.map((f) => `${f.from} -> ${f.to}`))].join(', ')}).`);
      }
    }
  } catch (error) {
    logger.warn(`Links of site ${site._id} were not checked: ${error.message}`);
  }
  return moved;
}

/** The section headings of a page's source, in document appearance order. */
function extractHeadings(source) {
  const matches = [];

  // 1. Match SectionHeading, Heading, CTA, Hero, Banner titles/headings
  for (const m of source.matchAll(/<(?:SectionHeading|Heading|CTA|Hero|Banner|SectionHeader|PageHeader)[^>]*?\b(?:title|heading)=(?:"([^"]+)"|\{?['"`]([^'"`]+)['"`]\}?)/gi)) {
    matches.push({ index: m.index, text: m[1] || m[2] });
  }

  // 2. Match h1, h2, h3, h4 (including multi-line and inner elements like <span>, <strong>, etc.)
  for (const m of source.matchAll(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const raw = m[2].replace(/<[^>]+>/g, ' ').replace(/\{[^}]+\}/g, ' ').replace(/\s+/g, ' ').trim();
    if (raw && raw.length <= 120 && !raw.startsWith('http')) {
      matches.push({ index: m.index, text: raw });
    }
  }

  // 3. Match section / Section with aria-label or title
  for (const m of source.matchAll(/<(?:section|Section)[^>]*?\b(?:aria-label|title)=(?:"([^"]+)"|\{?['"`]([^'"`]+)['"`]\}?)/gi)) {
    matches.push({ index: m.index, text: m[1] || m[2] });
  }

  // 4. Match section / Section / div with id or name
  for (const m of source.matchAll(/<(?:section|Section|div)[^>]*?\b(?:id|name)=(?:"([^"]+)"|\{?['"`]([^'"`]+)['"`]\}?)/gi)) {
    const raw = m[1] || m[2];
    if (raw && !['root', 'app', 'main', 'container', 'wrapper', 'page', 'content'].includes(raw.toLowerCase())) {
      const text = raw.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim();
      matches.push({ index: m.index, text });
    }
  }

  // 5. Match JSX section comments e.g. {/* Hero Section */} or {/* Testimonials */}
  for (const m of source.matchAll(/\{\/\*\s*([A-Za-z0-9\s&,/-]{2,50}?)(?:\s+(?:Section|Block|Area))?\s*\*\/\}/gi)) {
    const text = m[1].replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim();
    if (text && !['End', 'Start', 'Comment', 'Todo', 'Note'].includes(text)) {
      matches.push({ index: m.index, text });
    }
  }

  // 6. Match common Section components e.g. <Features />, <Testimonials />, <Pricing />
  const COMPONENT_REGEX = /<((?:Hero|About|Services|Process|Features|Testimonials|Team|Stats|Pricing|FAQ|Faq|Contact|CTA|Portfolio|Gallery|Blog|Newsletter|Values|Timeline|History|Partners|Clients|Work|CaseStudies|Showcase|Reviews|ContactForm|CallToAction|Benefits|Comparison|HowItWorks)[A-Za-z0-9]*)\b[^>]*\/?>/g;
  for (const m of source.matchAll(COMPONENT_REGEX)) {
    const hasExistingMatch = matches.some((item) => item.index >= m.index && item.index < m.index + m[0].length);
    if (!hasExistingMatch) {
      const compName = m[1];
      const text = compName.replace(/([a-z])([A-Z])/g, '$1 $2').trim();
      matches.push({ index: m.index, text });
    }
  }

  // 7. Look for section / Section blocks without explicit headings (e.g. stats, logos, partners, faq, form)
  for (const m of source.matchAll(/<(?:section|Section)(?:[^>]*?)>([\s\S]*?)<\/(?:section|Section)>/gi)) {
    const content = m[1];
    const hasExistingMatch = matches.some((item) => item.index >= m.index && item.index < m.index + m[0].length);
    if (!hasExistingMatch) {
      if (/\b(stat|stats|metrics)\b/i.test(content)) {
        matches.push({ index: m.index, text: 'Key Statistics' });
      } else if (/\b(logo|logos|partners|clients)\b/i.test(content)) {
        matches.push({ index: m.index, text: 'Partners & Logos' });
      } else if (/\b(faq|questions)\b/i.test(content)) {
        matches.push({ index: m.index, text: 'Frequently Asked Questions' });
      } else if (/<form\b/i.test(content)) {
        matches.push({ index: m.index, text: 'Contact Form' });
      }
    }
  }

  matches.sort((a, b) => a.index - b.index);

  const found = [];
  for (const item of matches) {
    const text = String(item.text || '').replace(/\s+/g, ' ').trim();
    if (text && text.length <= 120 && !found.some((existing) => existing.toLowerCase() === text.toLowerCase())) {
      found.push(text);
    }
  }

  return found.slice(0, 50);
}

const SECTION_ATTRS = '((?:"[^"]*"|\'[^\']*\'|\\{(?:[^{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*\\}|[^>"\'{}])*)';
const NOT_A_SECTION_IMPORT = /\/(?:data|utils?|hooks?|lib|context|store|assets|constants|config|services?)(?:\/|$)|\.(?:css|scss|json|png|jpe?g|svg|webp|gif|avif|js)$/i;
const SHARED_CHROME = /^(?:Layout|Navbar|Navigation|Nav|NavBar|Header|SiteHeader|Footer|SiteFooter|Outlet|Link|NavLink|Helmet|Seo|SEO|Meta|ScrollToTop|Reveal|Motion|Container|Wrapper)$/;

const wordsOf = (value) => String(value || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
const plainText = (markup) => String(markup || '').replace(/<[^>]+>/g, ' ').replace(/\{[^}]*\}/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const attrOf = (attrs, name) => {
  const m = new RegExp(`\\b${name}=(?:"([^"]+)"|'([^']+)'|\\{\\s*['"\`]([^'"\`]+)['"\`]\\s*\\})`, 'i').exec(attrs || '');
  return m ? (m[1] || m[2] || m[3]) : null;
};

/**
 * The sections of one page, in the order they appear, read from whatever the page's source really contains. Nothing is assumed about
 * names or templates: a section is an inline <section> block, or a component the page imports from its own project and renders.
 * Returns [{ id, name, kind, domId, order }] with ids that stay the same while the section stays in the same place
 * (the element's own id when it has one, otherwise a slug of its name plus a counter for duplicates). Returns [] when the source has
 * neither, so the caller can say so honestly instead of inventing sections.
 */
function extractSections(source, { withRanges = false } = {}) {
  const text = String(source || '');
  const found = [];

  // 1. Inline <section> blocks. An outer section ends where its first nested section starts, so nested ones are listed too.
  const opens = [...text.matchAll(new RegExp(`<(?:section|Section)\\b${SECTION_ATTRS}>`, 'g'))];
  const ranges = [];
  opens.forEach((open, i) => {
    const start = open.index;
    const nextOpen = i + 1 < opens.length ? opens[i + 1].index : text.length;
    const closeSection = text.slice(start).search(/<\/(?:section|Section)>/);
    const end = Math.min(nextOpen, closeSection >= 0 ? start + closeSection + 10 : text.length);
    const attrs = open[1];
    const body = text.slice(start, end);
    let name = attrOf(attrs, 'aria-label') || attrOf(attrs, 'title');
    if (!name) { const h = /<h([12])[^>]*>([\s\S]*?)<\/h\1>/i.exec(body) || /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(body); const t = h && plainText(h[2] || h[1]); if (t && t.length <= 120) name = t; }
    if (!name) { const m = /<(?:SectionHeading|Heading|SectionHeader|PageHeader)[^>]*?\b(?:title|heading)=(?:"([^"]+)"|\{?['"`]([^'"`]+)['"`]\}?)/i.exec(body); if (m) name = m[1] || m[2]; }
    const domId = attrOf(attrs, 'id');
    if (!name && domId) name = wordsOf(domId);
    if (!name) {
      if (/\b(stat|stats|metrics)\b/i.test(body)) name = 'Key Statistics';
      else if (/\b(logo|logos|partners|clients)\b/i.test(body)) name = 'Partners & Logos';
      else if (/\b(faq|questions)\b/i.test(body)) name = 'Frequently Asked Questions';
      else if (/<form\b/i.test(body)) name = 'Contact Form';
    }
    ranges.push([start, end]);
    found.push({ index: start, end, name: name || null, kind: 'section', domId: domId || null });
  });

  // 2. Components this page imports from its own project and renders (a page built from section components keeps the sections in
  // other files). Anything inside an inline section already belongs to that section.
  const local = new Map(); // local name -> the name it was exported under
  for (const m of text.matchAll(/import\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) if (!NOT_A_SECTION_IMPORT.test(m[2])) local.set(m[1], m[1]);
  for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) if (!NOT_A_SECTION_IMPORT.test(m[2])) for (const part of m[1].split(',')) { const [original, alias] = part.split(/\s+as\s+/i).map((x) => x.trim()); const name = alias || original; if (/^[A-Z]/.test(name)) local.set(name, original); }
  for (const m of text.matchAll(/<([A-Z][A-Za-z0-9]*)\b(?:[^>]*?\b(?:title|heading|label)=(?:"([^"]+)"|\{?['"`]([^'"`]+)['"`]\}?))?/g)) {
    if (!local.has(m[1]) || SHARED_CHROME.test(m[1])) continue;
    if (ranges.some(([a, b]) => m.index >= a && m.index < b)) continue;
    // `if (!l) return <NotFound />`: what the page shows INSTEAD of itself when its record is missing, not one of its sections.
    if (/\bif\s*\([^\n]*\)\s*return\s*\(?\s*$/.test(text.slice(Math.max(0, m.index - 200), m.index).split('\n').pop())) continue;
    found.push({ index: m.index, end: null, name: m[2] || m[3] || wordsOf(local.get(m[1])), kind: 'component', domId: null });
  }

  found.sort((a, b) => a.index - b.index);
  const seen = new Map();
  const lineAt = (offset) => text.slice(0, offset).split('\n').length;
  return found.slice(0, 60).map((item, order) => {
    const name = String(item.name || `Section ${order + 1}`).replace(/\s+/g, ' ').trim().slice(0, 120);
    const base = (item.domId || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    // The lines the section's own JSX covers in the page file: the preview's component identity reports a clicked element by its line.
    const end = item.end ?? jsxElementEnd(text, item.index);
    return { id: count === 1 ? base : `${base}-${count}`, name, kind: item.kind, domId: item.domId, order, line: lineAt(item.index), endLine: end ? lineAt(end) : lineAt(item.index), ...(withRanges ? { index: item.index, end: item.end } : {}) };
  });
}

/**
 * A location the preview reported for a clicked element (component identity: the file and line of its JSX, and the chain of components
 * around it with the place each one is used). Only well-formed values are kept.
 */
function cleanSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const file = (value) => (typeof value === 'string' && /^[\w@./ -]{1,300}$/.test(value) && !value.includes('..') ? value.replace(/^\/+/, '') : null);
  const line = (value) => (Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) < 1e6 ? Number(value) : null);
  const out = { file: file(raw.file), line: line(raw.line) };
  if (!out.file || !out.line) return null;
  const trail = Array.isArray(raw.trail) ? raw.trail.slice(-16).map((item) => ({ name: String(item?.name || '').slice(0, 80), file: file(item?.file), usageFile: file(item?.usageFile), usageLine: line(item?.usageLine) })) : [];
  // The stable ids and the evidence the preview read from the clicked element (what it is, what it says, what it does). None of it is
  // trusted on its own: identifyElement() checks it against the current source.
  const id = (value) => (typeof value === 'string' && /^[\w:.@/#-]{1,160}$/.test(value) ? value : null);
  const attrs = raw.attrs && typeof raw.attrs === 'object' ? Object.fromEntries(Object.entries(raw.attrs).filter(([key]) => /^[a-zA-Z][\w:-]{0,40}$/.test(key)).slice(0, 14).map(([key, value]) => [key, String(value ?? '').slice(0, 160)])) : {};
  const evidence = {
    identity: require('./templateTargetResolver').cleanIdentity(raw.identity),
    elementId: id(raw.elementId), componentId: id(raw.componentId), sectionId: id(raw.sectionId), pageId: id(raw.pageId),
    column: Number.isInteger(Number(raw.column)) && Number(raw.column) >= 0 ? Number(raw.column) : null,
    tag: /^[A-Za-z][\w.-]{0,40}$/.test(String(raw.tag || '')) ? String(raw.tag) : null,
    text: String(raw.text || '').replace(/\s+/g, ' ').trim().slice(0, 200) || null,
    classes: String(raw.classes || '').replace(/\s+/g, ' ').trim().slice(0, 240) || null,
    attrs, handlers: Array.isArray(raw.handlers) ? raw.handlers.map((item) => String(item).slice(0, 40)).slice(0, 8) : [],
    repeatIndex: Number.isInteger(Number(raw.repeatIndex)) && Number(raw.repeatIndex) >= 0 ? Number(raw.repeatIndex) : null,
    repeatTotal: Number.isInteger(Number(raw.repeatTotal)) && Number(raw.repeatTotal) > 0 ? Number(raw.repeatTotal) : null,
    // The element's position among all copies of it on the page (repeatIndex counts only within its parent or section).
    srcIndex: Number.isInteger(raw.srcIndex) && raw.srcIndex >= 0 ? raw.srcIndex : null,
    srcTotal: Number.isInteger(raw.srcTotal) && raw.srcTotal > 0 ? raw.srcTotal : null,
    // Where the element is written, then each place that used its component (with list keys): the rendered instance's own path.
    at: require('./templateElementEditor').cleanAt(raw.at)
  };
  return { ...out, ...Object.fromEntries(Object.entries(evidence).filter(([, value]) => value !== null && !(Array.isArray(value) && !value.length) && !(value && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length))), component: String(raw.component || '').slice(0, 80) || null, trail };
}


/**
 * Which element of the CURRENT source the owner clicked in the preview. The preview reports where the element was written when the preview
 * was built (file, line, column) and what it saw (tag, text, classes, handlers). The source may have changed since (an earlier edit moved
 * lines), so the report is checked against the current file with the parser:
 *   valid      the element at that place is the one described
 *   relocated  it is no longer there, but exactly one element in the file matches the evidence
 *   ambiguous  several elements match (a card repeated by .map(), the same button twice): the candidates are returned, nothing is guessed
 *   stale      nothing matches: the preview is older than the source
 * @returns {{ status, confidence, file, line, tag, component, hierarchy, section, text, attrs, classNames, handlers, styles, repeated, dataSource, shared, usedBy, candidates, evidence }}
 */
function identifyElement(files, page, rawSource, { graph = null } = {}) {
  const source = cleanSource(rawSource);
  if (!source) return null;
  const graphApi = require('./templateDependencyGraph');
  const file = (files || []).find((item) => item.path === source.file);
  const result = { status: 'stale', confidence: 0, file: source.file, line: source.line, column: source.column || null, elementId: source.elementId || null, componentId: source.componentId || null, component: source.component || null, hierarchy: (source.trail || []).map((part) => part.name).filter(Boolean), candidates: [], evidence: [] };
  if (!file || typeof file.content !== 'string') { result.evidence.push(`${source.file} is not in the current source`); return result; }
  const ast = graphApi.parseSource(file.content);
  if (!ast) { result.status = 'unverified'; result.confidence = 0.4; result.evidence.push('the file could not be parsed; the reported line is used as given'); return result; }
  const norm = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const describeNode = (node, parents) => {
    const open = node.openingElement;
    const tag = graphApi.jsxName(open.name);
    const attrs = {};
    const handlers = [];
    for (const attribute of open.attributes || []) {
      if (attribute.type !== 'JSXAttribute' || !attribute.name?.name) continue;
      const name = attribute.name.name;
      const value = graphApi.stringOf(attribute.value);
      if (/^on[A-Z]/.test(name)) handlers.push(name);
      else if (value !== null && name !== 'className') attrs[name] = value.slice(0, 160);
      else if (name === 'className') attrs.className = (value !== null ? value : file.content.slice(attribute.value?.start || 0, attribute.value?.end || 0)).slice(0, 240);
    }
    const text = norm(file.content.slice(node.start, node.end).replace(/<[^>]+>/g, ' ').replace(/\{[^{}]*\}/g, ' ')).slice(0, 200);
    const chain = parents.filter((item) => ['JSXElement', 'CallExpression', 'FunctionDeclaration', 'ArrowFunctionExpression', 'VariableDeclarator'].includes(item.type));
    const mapCall = [...parents].reverse().find((item) => item.type === 'CallExpression' && item.callee?.type === 'MemberExpression' && ['map', 'flatMap'].includes(item.callee.property?.name));
    const owner = [...parents].reverse().find((item) => (item.type === 'FunctionDeclaration' && /^[A-Z]/.test(item.id?.name || '')) || (item.type === 'VariableDeclarator' && /^[A-Z]/.test(item.id?.name || '') && /Function/.test(item.init?.type || '')));
    const sectionParent = [...parents].reverse().find((item) => item.type === 'JSXElement' && /^(?:section|header|footer|nav|main|aside|Section)\b/.test(graphApi.jsxName(item.openingElement.name)));
    return {
      tag, attrs, handlers, text, line: node.loc.start.line, column: node.loc.start.column, start: node.start, end: node.end,
      repeated: Boolean(mapCall), repeatSource: mapCall ? file.content.slice(mapCall.callee.object.start, mapCall.callee.object.end).slice(0, 80) : null,
      component: owner ? (owner.id?.name || null) : null,
      section: sectionParent ? { tag: graphApi.jsxName(sectionParent.openingElement.name), line: sectionParent.loc.start.line, id: (sectionParent.openingElement.attributes.find((a) => a.name?.name === 'id') ? graphApi.stringOf(sectionParent.openingElement.attributes.find((a) => a.name?.name === 'id').value) : null) } : null,
      depth: chain.length
    };
  };
  const elements = [];
  graphApi.walk(ast.program, (node, parents) => { if (node.type === 'JSXElement') elements.push(describeNode(node, parents)); return true; });
  if (!elements.length) { result.evidence.push('the file renders no elements'); return result; }
  const wantedTag = source.tag ? norm(source.tag) : null;
  const wantedText = norm(source.text);
  const wantedClasses = norm(source.classes).split(' ').filter(Boolean);
  const score = (item) => {
    let points = 0;
    if (wantedTag) points += norm(item.tag) === wantedTag ? 3 : -3;
    if (wantedText) points += item.text && (item.text === wantedText || item.text.includes(wantedText) || wantedText.includes(item.text)) ? 3 : -1;
    if (wantedClasses.length) { const have = norm(item.attrs.className || '').split(' '); points += wantedClasses.filter((name) => have.includes(name)).length / wantedClasses.length * 2; }
    for (const [key, value] of Object.entries(source.attrs || {})) if (item.attrs[key] !== undefined) points += norm(item.attrs[key]) === norm(value) ? 1 : -0.5;
    for (const handler of source.handlers || []) points += item.handlers.includes(handler) ? 1 : -0.5;
    return points;
  };
  // 1) the element written at the reported place
  const atPlace = elements.filter((item) => item.line === source.line && (source.column === null || source.column === undefined || item.column === source.column));
  const sameLine = atPlace.length ? atPlace : elements.filter((item) => item.line === source.line);
  const hasEvidence = Boolean(wantedTag || wantedText || wantedClasses.length || (source.handlers || []).length);
  const here = sameLine.slice().sort((a, b) => score(b) - score(a))[0];
  const fits = (item) => !hasEvidence || score(item) >= (wantedTag ? 3 : 1);
  let chosen = null;
  if (here && fits(here)) { chosen = here; result.status = 'valid'; result.confidence = hasEvidence ? 0.95 : 0.8; result.evidence.push(`the element at ${source.file}:${source.line} matches what the preview saw`); }
  else if (hasEvidence) {
    // 2) the source moved: search the file for the evidence
    const ranked = elements.map((item) => ({ item, points: score(item) })).filter((entry) => entry.points >= (wantedTag ? 3 : 1)).sort((a, b) => b.points - a.points);
    const top = ranked.filter((entry) => entry.points === ranked[0]?.points);
    if (top.length === 1) { chosen = top[0].item; result.status = 'relocated'; result.confidence = 0.8; result.evidence.push(`the element moved from line ${source.line} to line ${chosen.line}; found again by its tag, text and attributes`); }
    else if (top.length > 1) {
      result.status = 'ambiguous'; result.confidence = 0.4;
      result.candidates = top.slice(0, 5).map((entry) => ({ file: source.file, line: entry.item.line, tag: entry.item.tag, text: entry.item.text.slice(0, 80), repeated: entry.item.repeated, component: entry.item.component }));
      // elements repeated by .map() are one place in the code: that is not a guess between different places
      if (top.every((entry) => entry.item.repeated && entry.item.repeatSource === top[0].item.repeatSource && entry.item.line === top[0].item.line)) { chosen = top[0].item; result.status = 'valid'; result.confidence = 0.85; result.evidence.push('the element is rendered once per record by .map(); one place in the code'); }
      else result.evidence.push(`${top.length} elements in ${source.file} match the evidence`);
    } else result.evidence.push(`nothing in ${source.file} matches the element the preview reported (line ${source.line})`);
  } else if (here) { chosen = here; result.status = 'unverified'; result.confidence = 0.5; result.evidence.push('the preview gave no evidence besides the line; the nearest element is used'); }
  if (!chosen) return result;
  Object.assign(result, {
    line: chosen.line, column: chosen.column, tag: chosen.tag, text: chosen.text, attrs: chosen.attrs, classNames: norm(chosen.attrs.className || '').split(' ').filter(Boolean), handlers: chosen.handlers,
    component: chosen.component || result.component, repeated: chosen.repeated, section: chosen.section
  });
  if (chosen.repeated) {
    // the records the repeated element shows: the array that .map() runs over, and the file that holds it when it is imported
    const name = String(chosen.repeatSource || '').split('.')[0].replace(/[^\w$]/g, '');
    const byPath = new Map((files || []).map((item) => [item.path, item]));
    const imported = name ? require('../ai/pageDistinctness').importMap(file, byPath).get(name) : null;
    result.dataSource = { name: chosen.repeatSource, file: imported || (name && new RegExp(`(?:const|let|var)\\s+${name}\\b`).test(file.content) ? file.path : null) };
  }
  // the styles the element uses: the class names and the stylesheet rules that mention them
  const sheets = (files || []).filter((item) => /\.css$/i.test(item.path) && typeof item.content === 'string');
  result.styles = result.classNames.slice(0, 12).map((name) => ({ className: name, rules: sheets.filter((sheet) => new RegExp(`\\.${name.replace(/[^\w-]/g, '')}\\b`).test(sheet.content)).map((sheet) => sheet.path).slice(0, 3) })).filter((entry) => entry.rules.length);
  if (graph) {
    result.shared = graph.isShared(source.file);
    result.frame = graph.isFrame(source.file);
    result.usedBy = graph.pagesUsing(source.file).map((item) => item.name);
  }
  return result;
}

/** The line in the page's own component file where the clicked element is: its own line there, or where its component is used there. */
function pageAnchor(source, componentPath) {
  const clean = cleanSource(source);
  const path = String(componentPath || '').replace(/^\/+/, '');
  if (!clean || !path) return null;
  if (clean.file === path) return clean.line;
  for (let i = clean.trail.length - 1; i >= 0; i -= 1) if (clean.trail[i].usageFile === path && clean.trail[i].usageLine) return clean.trail[i].usageLine;
  return null;
}

/** The section of the page that holds the clicked element, by its position in the page's source (not by its heading), or null. */
function sectionAtSource(files, page, source) {
  const line = pageAnchor(source, page?.componentPath);
  if (!line) return null;
  const text = String((files || []).find((file) => file.path === page.componentPath)?.content || '');
  const list = extractSections(text);
  // The innermost section whose lines hold the anchor (an outer section can contain nested ones).
  const holding = list.filter((item) => item.line <= line && line <= item.endLine).sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line));
  const item = holding[0];
  return item ? { number: item.order + 1, name: item.name, id: item.id, record: null, dataPath: null, records: [] } : null;
}

/**
 * The source of every section of a page, as the panel numbers them (the same order as extractSections): [{ number, name, source }].
 * A section's source runs from where it starts to where the next one starts (the last one to the end of its own block / tag).
 */
function sectionBlocks(source) {
  const text = String(source || '');
  const list = extractSections(text, { withRanges: true });
  // Items that start at the same place are the same block of source (the panel numbers each of them).
  const starts = [...new Set(list.map((item) => item.index))].sort((x, y) => x - y);
  return starts.map((start, i) => {
    const items = list.map((item, k) => ({ item, number: k + 1 })).filter((entry) => entry.item.index === start);
    const inline = items.find((entry) => entry.item.kind === 'section')?.item;
    const next = starts[i + 1];
    // A section is its own element: an inline <section> up to its closing tag, a section component up to the end of its JSX element.
    // The code between two sections (a wrapper, a results bar, an empty state) belongs to the page, not to the section before it.
    const own = inline?.end ?? jsxElementEnd(text, start);
    const end = Math.min(own ?? next ?? text.length, next ?? text.length);
    return { numbers: items.map((entry) => entry.number), number: items[0].number, name: (inline || items[0].item).name, source: text.slice(start, end) };
  });
}

/**
 * Which section of the page a name the studio sent belongs to. The section pop-up names a block by its first heading, which for a grid of
 * cards is the heading of the FIRST CARD ("Anatomy and Physiology"), one record of a data file, not a section of the page. Returns
 * { number, name, record, dataPath, records } (record: the card that was named; records: the names of all the records the section
 * shows, when it shows one element per record), or null when the name cannot be placed.
 */
function resolveSection(files, page, name, source = null) {
  // The exact place of the clicked element in the code decides; the name is the fallback (and adds the card that was opened when it agrees).
  const placed = source ? sectionAtSource(files, page, source) : null;
  const named = name ? resolveSectionByName(files, page, name) : null;
  if (placed) return named && named.number === placed.number ? named : placed;
  return named;
}

function resolveSectionByName(files, page, name) {
  const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const byPath = new Map((files || []).map((file) => [file.path, file]));
  const source = String(byPath.get(page.componentPath)?.content || '');
  const blocks = sectionBlocks(source);
  const numbered = blocks.flatMap((block) => block.numbers.map((number) => ({ number, name: block.name, start: source.indexOf(block.source), tag: (/^<([A-Z][\w.]*)/.exec(block.source) || [])[1] || null })));
  const contract = require('./templateDataContract');
  const data = require('../ai/pageDistinctness').reachableFiles(page.componentPath, byPath, 2).filter((path) => /^src\/data\//.test(path) && byPath.has(path));
  const recordNames = (path) => [...String(byPath.get(path)?.content || '').matchAll(/\b(?:name|title)\s*:\s*(['"`])([^'"`\n]{2,80})\1/g)].map((match) => match[2]).slice(0, 24);
  // A section drawn once per record: its component is rendered inside a .map( over the records.
  const perRecord = numbered.filter((item) => item.tag && item.start >= 0 && [...source.matchAll(/\.map\(/g)].some((match) => { const open = match.index + match[0].length - 1; const body = contract.callBody(source, open); return item.start > open && item.start < open + body.length; }));
  const recordsOf = (item) => {
    // The data the page maps over for this section: an imported records file named in the code just before it.
    const before = source.slice(Math.max(0, item.start - 900), item.start);
    const path = data.find((candidate) => { const exports = [...String(byPath.get(candidate)?.content || '').matchAll(/export\s+const\s+([A-Za-z_$][\w$]*)/g)].map((match) => match[1]); return exports.some((exp) => new RegExp(`\\b${exp}\\b`).test(before) || new RegExp(`\\b${exp}\\b`).test(source.slice(0, 2000)) && before.includes('.map(')); });
    return path ? { dataPath: path, records: recordNames(path) } : { dataPath: null, records: [] };
  };
  const exact = numbered.find((item) => norm(item.name) === norm(name));
  if (exact) return { number: exact.number, name: exact.name, record: null, ...(perRecord.includes(exact) ? recordsOf(exact) : { dataPath: null, records: [] }) };
  // The heading of one card: the name of a record in a data file the page shows, drawn by the one section that renders a card per record.
  const holder = data.find((path) => recordNames(path).some((value) => norm(value) === norm(name)));
  if (!holder || perRecord.length === 0) return null;
  const section = perRecord.length === 1 ? perRecord[0] : perRecord.find((item) => recordsOf(item).dataPath === holder);
  if (!section) return null;
  return { number: section.number, name: section.name, record: name, dataPath: holder, records: recordNames(holder) };
}

/** Where the JSX element that opens at `start` ends (after `/>` or its matching closing tag), or null when it cannot be read. */
function jsxElementEnd(text, start) {
  const name = (/^<([A-Za-z][\w.]*)/.exec(text.slice(start, start + 200)) || [])[1];
  if (!name) return null;
  let depth = 0;
  let quote = null;
  for (let i = start + 1 + name.length; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { if (c === quote && text[i - 1] !== '\\') quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    else if (depth === 0 && c === '/' && text[i + 1] === '>') return i + 2;
    else if (depth === 0 && c === '>') {
      const tag = new RegExp(`<(/?)${name.replace(/\./g, '\\.')}(?![\\w.])`, 'g');
      tag.lastIndex = i + 1;
      for (let m = tag.exec(text); m; m = tag.exec(text)) {
        if (m[1]) { const close = text.indexOf('>', m.index); return close >= 0 ? close + 1 : null; }
        const inner = jsxElementEnd(text, m.index); // a nested element of the same name is skipped as a whole
        if (inner === null) return null;
        tag.lastIndex = inner;
      }
      return null;
    }
  }
  return null;
}

/**
 * What a page currently shows, as [{ id, name, kind, domId, order }]. Read from the page's own component file first; when that has no
 * recognisable structure the plan's description and then the template's own list are used (both are real data, never invented).
 */
async function describeSectionItems(site, page) {
  let items = [];
  try {
    const clean = (p) => String(p || '').replace(/^\/+/, '');
    const targetPath = clean(page.componentPath);
    const project = await require('../../models/Project').findOne({ _id: site.projectId }, { files: 1 }).lean();
    const stored = (project?.files || []).find((f) => clean(f.path) === targetPath || f.path === page.componentPath);
    if (stored) {
      const file = await require('../storage/s3BlobStorage').hydrateFile(stored);
      const source = String(file.content || '');
      items = extractSections(source, { withRanges: true }).map(({ index, end, ...item }) => {
        const own = source.slice(index, end ?? index);
        const imageLayout = /\bdata-image-layout="([a-z0-9-]+)"/.exec(own.slice(0, 600));
        const pictureCount = (own.match(/<img\b[^>]*\bsrc="[^"]+"/g) || []).length;
        const sectionLayout = /\bdata-section-layout="([a-z0-9-]+)"/.exec(own);
        return { ...item, ...(imageLayout ? { imageLayout: imageLayout[1] } : {}), ...(sectionLayout ? { sectionLayout: sectionLayout[1] } : {}), ...(pictureCount ? { pictureCount } : {}) };
      });
      if (!items.length) items = namesToItems(extractHeadings(source));
    }
  } catch (error) { logger.warn(`Sections of page ${page?._id} could not be read: ${error.message}`); }

  if (!items.length && page?.description) items = namesToItems(page.description.split(/\s*·\s*/).map((s) => s.trim()).filter(Boolean));

  if (!items.length && site?.templateId) {
    try {
      const template = require('../templates/templateService').resolveTemplate(site.templateId, { user: { _id: site.userId } });
      const tPage = template?.pages?.find((p) => p.path === page.route || p.file === page.componentPath);
      if (Array.isArray(tPage?.sections) && tPage.sections.length) items = namesToItems(tPage.sections.filter(Boolean));
    } catch (error) { logger.warn(`Template sections for page ${page?._id} could not be read: ${error.message}`); }
  }
  return items;
}

function namesToItems(names) {
  const seen = new Map();
  return names.map((raw, order) => {
    const name = String(raw).replace(/\s+/g, ' ').trim().slice(0, 120);
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    return { id: count === 1 ? base : `${base}-${count}`, name, kind: 'heading', domId: null, order };
  });
}


// ---- Header and footer ----------------------------------------------------------------------------------------------------
// The Content list shows the page's own sections. The site's Header and Footer are separate, first-class entries: they are found in the
// project's real files (a shared component, a layout, or an inline <header> / <footer> of the page) and are never counted among the numbered
// sections, so the numbers the owner and the AI use for sections do not move.

const HEADER_COMPONENT = /^(?:Site)?(?:Header|Navbar|NavBar|Navigation|TopBar|TopNav|MainNav|Masthead|Nav)$/;
const FOOTER_COMPONENT = /^(?:Site)?(?:Footer|BottomBar)$/;
const CHROME_PRIORITY = ['Header', 'SiteHeader', 'Navbar', 'NavBar', 'Navigation', 'TopBar', 'TopNav', 'MainNav', 'Masthead', 'Nav', 'Footer', 'SiteFooter', 'BottomBar'];
const LAYOUT_FILE = /(?:^|\/)(?:App|Layout|[A-Za-z]*Layout|Shell|Root|Template|MainLayout|SiteLayout)\.(?:jsx?|tsx?)$/;
const SOURCE_FILE = /^src\/.*\.(?:jsx?|tsx?)$/;
const lineOfIndex = (text, index) => text.slice(0, Math.max(0, index)).split('\n').length;
const baseName = (path) => String(path).split('/').pop().replace(/\.[^.]+$/, '');
const cleanPath = (value) => String(value || '').replace(/^\/+/, '');

/** The first line of the element a component renders (its outermost JSX), so the entry can point at the real source. */
function chromeRootLine(source, tag) {
  const direct = new RegExp(`<${tag}\\b`, 'i').exec(source);
  if (direct) return lineOfIndex(source, direct.index);
  const returned = /return\s*\(?\s*</.exec(source);
  return returned ? lineOfIndex(source, returned.index) : 1;
}

/**
 * Where the header and footer of one page are written. Pure: `files` = [{ path, content }] (the project's files), `pagePath` = the page's file.
 *   scope 'page'    the page itself renders its own <header> / <footer> (also a captured or cloned page)
 *   scope 'shared'  a component or layout file renders it, so one edit reaches every page that uses it
 * A kind with nothing found is { missing: true }, so the list can offer to add one instead of showing an empty row.
 */
function findChrome({ files, pagePath }) {
  const list = (files || []).filter((file) => file && typeof file.content === 'string' && SOURCE_FILE.test(cleanPath(file.path)));
  const byPath = new Map(list.map((file) => [cleanPath(file.path), file]));
  const page = byPath.get(cleanPath(pagePath)) || null;
  const pageSource = page ? page.content : '';
  const importers = list.filter((file) => LAYOUT_FILE.test(cleanPath(file.path)) || cleanPath(file.path) === cleanPath(pagePath));
  const result = {};

  for (const kind of ['header', 'footer']) {
    const nameRe = kind === 'header' ? HEADER_COMPONENT : FOOTER_COMPONENT;
    const tag = kind === 'header' ? 'header' : 'footer';
    const label = kind === 'header' ? 'Header' : 'Footer';
    const item = (extra) => ({ id: kind, name: label, kind, missing: false, ...extra });

    // 1. A component file: the one the page (or the layout around every page) imports.
    const candidates = list.filter((file) => nameRe.test(baseName(file.path)) && !/\.(?:test|spec|stories)\./.test(file.path) && file !== page)
      .sort((a, b) => CHROME_PRIORITY.indexOf(baseName(a.path).replace(/^Site/, '')) - CHROME_PRIORITY.indexOf(baseName(b.path).replace(/^Site/, '')));
    const importedBy = (candidate) => importers.filter((file) => new RegExp(`from\\s+['"][^'"]*\\/${baseName(candidate.path)}(?:\\.[jt]sx?)?['"]`).test(file.content));
    const pageImports = candidates.filter((candidate) => page && importedBy(candidate).includes(page));
    const layoutImports = candidates.filter((candidate) => importedBy(candidate).some((file) => file !== page));
    const chosen = pageImports[0] || layoutImports[0] || (candidates.length === 1 ? candidates[0] : null);
    if (chosen) {
      const where = importedBy(chosen);
      result[kind] = item({ scope: 'shared', component: baseName(chosen.path), file: cleanPath(chosen.path), line: chromeRootLine(chosen.content, tag), usedBy: where.some((file) => file !== page) ? 'layout' : 'page' });
      continue;
    }
    // 2. Written inline in the page itself (captured and cloned pages, or a page that builds its own chrome).
    const inline = new RegExp(`<${tag}\\b`, 'i').exec(pageSource);
    if (inline) { result[kind] = item({ scope: 'page', component: null, file: cleanPath(pagePath), line: lineOfIndex(pageSource, inline.index) }); continue; }
    // 3. Written inline in the layout / App that wraps every page.
    const layout = importers.find((file) => file !== page && new RegExp(`<${tag}\\b`, 'i').test(file.content));
    if (layout) { result[kind] = item({ scope: 'shared', component: baseName(layout.path), file: cleanPath(layout.path), line: chromeRootLine(layout.content, tag), usedBy: 'layout' }); continue; }
    result[kind] = { id: kind, name: label, kind, missing: true, scope: null, file: null, line: null };
  }
  return result;
}

/** The header and footer entries of a page, read from the project's real files (see findChrome). Never throws: unknown means "not found". */
async function describeChrome(site, page) {
  try {
    const project = await require('../../models/Project').findOne({ _id: site.projectId }, { files: 1 }).lean();
    const storage = require('../storage/s3BlobStorage');
    const files = [];
    for (const stored of (project?.files || [])) {
      if (!stored || !SOURCE_FILE.test(cleanPath(stored.path))) continue;
      // Only the files that can hold a header or footer are read: the page, the layouts that wrap pages, and the components named like one.
      const name = baseName(stored.path);
      const relevant = cleanPath(stored.path) === cleanPath(page?.componentPath) || LAYOUT_FILE.test(cleanPath(stored.path)) || HEADER_COMPONENT.test(name) || FOOTER_COMPONENT.test(name);
      if (!relevant) continue;
      if (files.length >= 60) break;
      const file = typeof stored.content === 'string' && stored.content !== '' ? stored : await storage.hydrateFile(stored).catch(() => null);
      if (file && typeof file.content === 'string') files.push({ path: stored.path, content: file.content });
    }
    return findChrome({ files, pagePath: page?.componentPath });
  } catch (error) {
    logger.warn(`Header and footer of page ${page?._id} could not be read: ${error.message}`);
    return { header: null, footer: null };
  }
}

/** The same sections, names only (the older shape). */
async function describeSections(site, page) {
  return (await describeSectionItems(site, page)).map((item) => item.name);
}

module.exports = { findChrome, describeChrome, identifyElement, resolveSection, sectionAtSource, pageAnchor, cleanSource, extractHeadings, extractSections, sectionBlocks, jsxElementEnd, describeSectionItems, describeSections, listPagesFor, healSampleRoutes, addPage, renamePage, deletePage, reorderPages, MAX_PAGES, assertNoRunningJob, changeFiles, undoFiles, bumpSite, reindex };
