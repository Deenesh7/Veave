/**
 * Websites. A page is opened in a real browser (Playwright/Chromium, so pages built by JavaScript are read as visitors see them), read by the
 * DOM walker (headings, paragraphs, lists, tables, pictures with their alt text and source address, hyperlinks, formulas) and photographed
 * for the preview. The crawl stays inside the limits it was given (depth, number of pages, same site), honours robots.txt, never opens a private
 * address (every browser request is checked, not just the first), and reads each page and each picture once.
 * Pictures are downloaded (when permitted) as the original files and kept with their source address. Linked PDFs and Office files can be
 * collected too and are read as documents of their own.
 */
const { newGuardedContext } = require('../../../security/browserGuard'); // untrusted pages: every connection checked at connect time (WP2 / F-SEC5)
const crypto = require('node:crypto');
const sharp = require('sharp');
const capture = require('../../../clone/websiteCaptureService');
const { launchChromium } = require('../../../browser/launchChromium');
const safety = require('../../../ai/research/browser/safety');
const { walkDom, walkHtml } = require('./domExtract');
const { fetchPublic, assertPublicUrl, FetchError, USER_AGENT } = require('./webFetch');
const { buildItems } = require('../itemTools');
const { makePictureRegistry } = require('../officeExtractors');
const { MIN_IMAGE_SIDE, clean, oneLine, findUrls, safeLink } = require('../common');

const DEFAULTS = { depth: 1, maxPages: 15, sameDomain: true, includeDocuments: false, maxDocuments: 5, downloadImages: true, respectRobots: true };
const LIMITS = { depth: 4, maxPages: Number.parseInt(process.env.WEB_CRAWL_MAX_PAGES, 10) || 60, maxDocuments: 15 };
const IMAGE_MAX_BYTES = 15 * 1024 * 1024;
const DOCUMENT_MAX_BYTES = 40 * 1024 * 1024;
const DOCUMENT_LINK = /\.(?:pdf|docx?|xlsx?|pptx?)(?:$|[?#])/i;
const PAGE_SKIP = /\.(?:zip|rar|7z|jpe?g|png|webp|gif|svg|ico|avif|mp4|webm|mp3|wav|css|js|json|xml|txt|csv)(?:$|[?#])/i;

const clampOptions = (given = {}) => ({
  depth: Math.min(LIMITS.depth, Math.max(0, Number.isFinite(Number(given.depth)) ? Number(given.depth) : DEFAULTS.depth)),
  maxPages: Math.min(LIMITS.maxPages, Math.max(1, Number(given.maxPages) || DEFAULTS.maxPages)),
  sameDomain: given.sameDomain !== false,
  includeDocuments: given.includeDocuments === true,
  maxDocuments: Math.min(LIMITS.maxDocuments, Math.max(0, Number(given.maxDocuments) || DEFAULTS.maxDocuments)),
  downloadImages: given.downloadImages !== false,
  respectRobots: given.respectRobots !== false,
  section: String(given.section || '').trim().slice(0, 200)
});

const sameSite = (a, b) => new URL(a).hostname.replace(/^www\./, '') === new URL(b).hostname.replace(/^www\./, '');

async function downloadPicture(src, fetchOptions) {
  if (/^data:image\//i.test(src)) {
    const match = /^data:image\/[\w+.-]+;base64,(.+)$/s.exec(src);
    if (!match || match[1].length > IMAGE_MAX_BYTES * 1.4) return null;
    return { bytes: Buffer.from(match[1], 'base64'), contentType: '' };
  }
  const got = await fetchPublic(src, { ...fetchOptions, maxBytes: IMAGE_MAX_BYTES, timeoutMs: 20000, headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8' } });
  return { bytes: got.buffer, contentType: got.contentType };
}

async function readPicture(bytes) {
  try {
    const meta = await sharp(bytes).metadata();
    if (!meta.width || !meta.height) return null;
    if (meta.format === 'svg') return { vector: true };
    const pass = ['png', 'jpeg', 'gif', 'webp', 'heif'].includes(meta.format);
    return { buffer: pass ? bytes : await sharp(bytes).png().toBuffer(), mime: pass ? (meta.format === 'jpeg' ? 'image/jpeg' : meta.format === 'heif' ? 'image/avif' : `image/${meta.format}`) : 'image/png', width: meta.width, height: meta.height };
  } catch { return null; }
}

/** The pages of one site, from `entry`. Everything found is passed on through ctx.onPage; linked documents are returned. */
async function crawl({ entry, options, ctx, deps = {} }) {
  const opts = clampOptions(options);
  const fetchOptions = { allowHosts: deps.allowHosts || [], signal: ctx.signal };
  const start = await assertPublicUrl(entry, { allowHosts: fetchOptions.allowHosts });
  const origin = start.origin;
  // "https://site.org/about#facilities" (or options.section: an id or a CSS selector) reads that part of the first page only.
  const section = String(options?.section || decodeURIComponent(start.hash.replace(/^#/, '')) || '').trim().slice(0, 200);
  const warnings = [];
  const register = makePictureRegistry(warnings);
  const robots = new safety.RobotsCache({ fetchText: async (url) => (await fetchPublic(url, { ...fetchOptions, maxBytes: 512 * 1024, timeoutMs: 8000 })).buffer.toString('utf8') });
  const guardCache = new Map();
  const guard = async (value) => {
    const host = new URL(value).host;
    if (!guardCache.has(host)) guardCache.set(host, assertPublicUrl(value, { allowHosts: fetchOptions.allowHosts }).then(() => true, () => false));
    return guardCache.get(host);
  };

  const browser = deps.browser || await launchChromium();
  const context = await newGuardedContext(browser, { userAgent: USER_AGENT, viewport: { width: 1280, height: 800 }, javaScriptEnabled: true, acceptDownloads: false, ignoreHTTPSErrors: false }, { allowHosts: fetchOptions.allowHosts });
  // Every request the page makes is checked, so a page cannot make the browser reach a private address. Pictures, media and fonts are not
  // loaded by the browser: pictures are downloaded separately, with the same checks, as files.
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (['image', 'media', 'font'].includes(request.resourceType())) return route.abort();
    const target = request.url();
    if (!/^https?:/i.test(target)) return /^(data|blob|about):/i.test(target) ? route.continue() : route.abort();
    return (await guard(target)) ? route.continue() : route.abort();
  });

  const queue = [{ url: start.href, depth: 0 }];
  const visited = new Set([capture.normalizeRoute(start.href, origin) || start.href]);
  const seenText = new Set();
  const imageUrls = new Map(); // address -> record id (one download per address)
  const documents = new Map();
  const skipped = [];
  let pageNumber = 0;
  let firstHtml = null;

  try {
    while (queue.length && pageNumber < opts.maxPages) {
      if (ctx.signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
      const { url, depth } = queue.shift();
      if (opts.respectRobots && !(await robots.allowed(url))) { skipped.push({ url, reason: 'robots.txt does not allow it' }); continue; }
      const page = await context.newPage();
      let read = null;
      let screenshot = null;
      let status = 0;
      try {
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        status = response?.status() || 0;
        await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
        // Content that loads as the visitor scrolls (lazy pictures, "load more" blocks).
        await page.evaluate(async () => { const step = Math.max(400, window.innerHeight); for (let y = 0; y < Math.min(document.body.scrollHeight, 12000); y += step) { window.scrollTo(0, y); await new Promise((resolve) => setTimeout(resolve, 120)); } window.scrollTo(0, 0); }).catch(() => {});
        if (status >= 400) { skipped.push({ url, reason: `HTTP ${status}` }); await page.close(); continue; }
        read = await page.evaluate(`(${walkDom.toString()})(document, location.href, ${JSON.stringify({ section: pageNumber === 0 ? section : '' })})`);
        if (pageNumber === 0 && section && read.sectionMissing) warnings.push(`The part "${section}" was not found on the page; the whole page was read.`);
        const blocked = safety.looksBlocked({ title: read.title, text: read.elements.map((e) => e.text || '').join(' '), status });
        if (blocked.blocked) { skipped.push({ url, reason: blocked.reason }); await page.close(); continue; }
        screenshot = await page.screenshot({ type: 'jpeg', quality: 70, fullPage: false }).catch(() => null);
        if (!firstHtml) firstHtml = await page.content().catch(() => null);
        read.finalUrl = page.url();
      } catch (error) {
        if (error?.code === 'CANCELLED') throw error;
        skipped.push({ url, reason: String(error.message).split('\n')[0].slice(0, 160) });
        await page.close().catch(() => {});
        continue;
      }
      await page.close().catch(() => {});
      // The same words under another address (tracking parameters, index pages) are one page.
      const signature = crypto.createHash('sha1').update(read.elements.filter((e) => e.region === 'main' && e.text).map((e) => e.text).join('\n')).digest('hex');
      if (read.elements.length && seenText.has(signature)) { skipped.push({ url, reason: 'the same content as a page already read' }); continue; }
      seenText.add(signature);

      pageNumber += 1;
      ctx.progress('text', pageNumber, Math.min(opts.maxPages, pageNumber + queue.length));
      const newImages = [];
      const drafts = [];
      for (const element of read.elements) {
        const nav = element.region === 'nav' || element.region === 'footer';
        if (element.type === 'image') {
          let record = null; let picture = null; let cached = false;
          if (opts.downloadImages && element.src) {
            if (imageUrls.has(element.src)) { record = imageUrls.get(element.src); cached = true; }
            else {
              try {
                const got = await downloadPicture(element.src, fetchOptions);
                picture = got && await readPicture(got.bytes);
                if (picture?.vector) { drafts.push({ type: 'image', sourceUrl: element.src, alt: oneLine(element.alt, 300), width: element.width, height: element.height, flags: ['vector-picture'], reviewNote: 'A vector (SVG) picture. It is listed with its address but not stored.', method: 'dom', engine: 'playwright' }); imageUrls.set(element.src, null); continue; }
                if (picture && Math.min(picture.width, picture.height) >= MIN_IMAGE_SIDE) { record = register(picture, pageNumber, newImages); imageUrls.set(element.src, record); } else imageUrls.set(element.src, null);
              } catch (error) { if (error?.code === 'CANCELLED') throw error; imageUrls.set(element.src, null); warnings.push(`A picture could not be downloaded (${oneLine(element.src, 90)}): ${String(error.message).slice(0, 80)}`); }
            }
            if (record && cached && !record.pages.includes(pageNumber)) record.pages.push(pageNumber);
          }
          if (record) drafts.push({ type: 'image', imageId: record.id, sourceUrl: element.src, width: record.width, height: record.height, alt: oneLine(element.alt || element.title, 300), ...(element.caption ? { caption: oneLine(element.caption, 400) } : {}), ...(record.pages.length > 1 ? { repeatedOn: record.pages.length } : {}), ...(nav ? { flags: ['site-chrome'] } : {}), links: element.links, method: 'dom', engine: 'playwright' });
          else if (!opts.downloadImages && element.src) drafts.push({ type: 'image', sourceUrl: element.src, alt: oneLine(element.alt, 300), width: element.width, height: element.height, flags: ['not-downloaded'], method: 'dom', engine: 'playwright' });
          continue;
        }
        const base = { method: 'dom', engine: 'playwright', ...(element.links?.length ? { links: element.links } : {}) };
        if (nav && (element.type === 'paragraph' || element.type === 'list' || element.type === 'heading')) { drafts.push({ type: 'metadata', kind: element.region === 'nav' ? 'navigation' : 'footer', text: oneLine(element.text || (element.listItems || []).join(' · '), 600), ...base }); continue; }
        if (element.type === 'heading') drafts.push({ type: 'heading', level: element.level, text: oneLine(element.text), ...base });
        else if (element.type === 'paragraph' || element.type === 'quote') drafts.push({ type: element.type, text: clean(element.text), ...base });
        else if (element.type === 'list') drafts.push({ type: 'list', listItems: element.listItems.map((value) => oneLine(value, 600)), levels: element.levels, text: element.listItems.map((value, i) => `${'  '.repeat(element.levels?.[i] || 0)}• ${oneLine(value, 600)}`).join('\n'), ...base });
        else if (element.type === 'table') drafts.push({ type: 'table', rows: element.rows.map((row) => row.map((cell) => oneLine(cell, 500))), cells: element.cells, headerRow: element.headerRow, ...(element.caption ? { caption: element.caption } : {}), text: element.rows.map((row) => row.join(' | ')).join('\n'), ...base });
        else if (element.type === 'equation') drafts.push({ type: 'equation', text: element.text, formula: element.formula, ...base });
      }
      // Hyperlinks of the page, once each; addresses typed in the text too.
      const seenLinks = new Set();
      const nextLinks = [];
      for (const anchor of read.anchors) {
        if (seenLinks.has(anchor.url)) continue;
        seenLinks.add(anchor.url);
        drafts.push({ type: 'link', url: anchor.url, text: anchor.text || anchor.url, linkSource: 'hyperlink', region: anchor.region, method: 'dom', engine: 'playwright' });
        if (!/^https?:/i.test(anchor.url)) continue;
        if (DOCUMENT_LINK.test(new URL(anchor.url).pathname + new URL(anchor.url).search)) { if (opts.includeDocuments && !documents.has(anchor.url) && documents.size < opts.maxDocuments) documents.set(anchor.url, anchor.text); continue; }
        if (depth >= opts.depth || PAGE_SKIP.test(new URL(anchor.url).pathname)) continue;
        if (opts.sameDomain && !sameSite(anchor.url, start.href)) continue;
        const normal = opts.sameDomain ? (capture.normalizeRoute(anchor.url, new URL(anchor.url).origin) || anchor.url) : anchor.url;
        if (visited.has(normal)) continue;
        nextLinks.push({ url: anchor.url, normal });
      }
      for (const item of drafts.filter((d) => d.type !== 'link' && d.type !== 'metadata')) for (const found of findUrls(item.text)) if (!seenLinks.has(found.url) && safeLink(found.url)) { seenLinks.add(found.url); drafts.push({ type: 'link', url: found.url, text: found.text, linkSource: 'text', method: 'text', engine: 'playwright' }); }
      for (const link of nextLinks) { if (visited.size >= opts.maxPages * 4) break; visited.add(link.normal); queue.push({ url: link.url, depth: depth + 1 }); }

      const items = buildItems(pageNumber, drafts, { engine: 'playwright', method: 'dom' });
      const title = read.title || items.find((item) => item.type === 'heading')?.text || read.finalUrl;
      const preview = screenshot ? { buffer: screenshot, mime: 'image/jpeg', width: 1280, height: 800 } : null;
      await ctx.onPage({ number: pageNumber, kind: 'page', title: oneLine(title, 160), url: read.finalUrl || url, width: 1280, height: 800, preview, items, newImages, scanned: false, needsVision: false, vectorOps: 0, chars: items.reduce((sum, item) => sum + (item.text || '').length, 0), hasImages: items.some((item) => item.type === 'image'), pageMeta: { language: read.language, description: read.description, canonical: read.canonical, ogImage: read.ogImage, structuredData: read.jsonld } });
    }
  } finally {
    await context.close().catch(() => {});
    if (!deps.browser) await browser.close().catch(() => {});
  }
  if (!pageNumber) throw Object.assign(new Error(skipped[0] ? `No page could be read (${skipped[0].reason}).` : 'No page could be read.'), { code: 'DOCUMENT_EMPTY' });
  for (const entry of skipped.slice(0, 10)) warnings.push(`Skipped ${oneLine(entry.url, 100)}: ${entry.reason}.`);

  const linked = [];
  for (const [url, text] of documents) {
    if (ctx.signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    try {
      const got = await fetchPublic(url, { ...fetchOptions, maxBytes: DOCUMENT_MAX_BYTES, timeoutMs: 45000 });
      linked.push({ url: got.url, name: decodeURIComponent(new URL(got.url).pathname.split('/').pop() || 'document').slice(0, 120) || 'document', text, buffer: got.buffer });
    } catch (error) { if (error?.code === 'CANCELLED') throw error; warnings.push(`A linked document could not be downloaded (${oneLine(url, 90)}): ${String(error.message).slice(0, 80)}`); }
  }
  return { metadata: { title: '', url: start.href, crawl: { pages: pageNumber, skipped: skipped.length, depth: opts.depth, maxPages: opts.maxPages, sameDomain: opts.sameDomain } }, pageCount: pageNumber, warnings, linkedDocuments: linked, originalHtml: firstHtml };
}

/** A static HTML file (no scripts run): the same reading over a parsed document. */
async function readHtmlFile(buffer, { ctx, base = 'https://example.invalid/' }) {
  const read = walkHtml(buffer.toString('utf8'), base);
  const drafts = [];
  for (const element of read.elements) {
    const nav = element.region === 'nav' || element.region === 'footer';
    const common = { method: 'dom', engine: 'html-parser', ...(element.links?.length ? { links: element.links } : {}) };
    if (nav && element.type !== 'image') { drafts.push({ type: 'metadata', kind: element.region, text: oneLine(element.text || (element.listItems || []).join(' · '), 600), ...common }); continue; }
    if (element.type === 'heading') drafts.push({ type: 'heading', level: element.level, text: oneLine(element.text), ...common });
    else if (element.type === 'paragraph' || element.type === 'quote') drafts.push({ type: element.type, text: clean(element.text), ...common });
    else if (element.type === 'list') drafts.push({ type: 'list', listItems: element.listItems, levels: element.levels, text: element.listItems.map((v) => `• ${v}`).join('\n'), ...common });
    else if (element.type === 'table') drafts.push({ type: 'table', rows: element.rows, cells: element.cells, headerRow: element.headerRow, text: element.rows.map((r) => r.join(' | ')).join('\n'), ...common });
    else if (element.type === 'equation') drafts.push({ type: 'equation', text: element.text, formula: element.formula, ...common });
    else if (element.type === 'image') drafts.push({ type: 'image', sourceUrl: /^https?:/i.test(element.src) ? element.src : undefined, alt: oneLine(element.alt, 300), flags: ['not-downloaded'], ...common });
  }
  const seen = new Set();
  for (const anchor of read.anchors) if (!seen.has(anchor.url)) { seen.add(anchor.url); drafts.push({ type: 'link', url: anchor.url, text: anchor.text || anchor.url, linkSource: 'hyperlink', method: 'dom', engine: 'html-parser' }); }
  const items = buildItems(1, drafts, { engine: 'html-parser', method: 'dom' });
  const { drawItems } = require('../previewDraw');
  const preview = await drawItems(items, { title: read.title }).catch(() => null);
  await ctx.onPage({ number: 1, kind: 'page', title: oneLine(read.title || items.find((i) => i.type === 'heading')?.text || '', 160), width: 900, height: 1200, preview, items, newImages: [], scanned: false, needsVision: false, vectorOps: 0, chars: items.reduce((s, i) => s + (i.text || '').length, 0), hasImages: false });
  return { metadata: { title: read.title, description: read.description, language: read.language }, pageCount: 1, warnings: [] };
}

module.exports = { crawl, readHtmlFile, clampOptions, DEFAULTS, LIMITS, FetchError };
