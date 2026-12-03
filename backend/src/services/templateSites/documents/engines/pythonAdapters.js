/**
 * Adapters for the Python engines: Docling (layout, tables, formulas, reading order), python-pptx (slides), BeautifulSoup (static HTML) and,
 * only when its AGPL licence is accepted, PyMuPDF. Each runs in the worker (pythonRunner.js) and answers in one element vocabulary; this file
 * turns that into the items of the review (ids, sections, captions, hyperlinks, pictures with their original bytes).
 */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const runner = require('./pythonRunner');
const { MIN_IMAGE_SIDE, clean, oneLine, findUrls, safeLink } = require('../common');
const { buildItems } = require('../itemTools');
const { makePictureRegistry, pictureFrom } = require('../officeExtractors');
const { drawItems } = require('../previewDraw');

const DOCLING_TIMEOUT_MS = Number.parseInt(process.env.DOCLING_TIMEOUT_MS, 10) || 20 * 60 * 1000;
const TITLE_PLACEHOLDERS = /^(title|center_title|ctr_title)$/;

async function workspace(buffer, extension) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'veave-engine-'));
  const file = path.join(dir, `input.${extension}`);
  await fs.writeFile(file, buffer);
  return { dir, file, outdir: path.join(dir, 'out'), cleanup: () => fs.rm(dir, { recursive: true, force: true }).catch(() => {}) };
}

const cleanLinks = (links) => (Array.isArray(links) ? links.map((link) => ({ url: safeLink(link.url), text: oneLine(link.text, 200) })).filter((link) => link.url) : []);
const withLinks = (draft, links) => { const list = cleanLinks(links); return list.length ? { ...draft, links: list } : draft; };

/** Reads the picture files a worker wrote into memory (they are deleted with the workspace). */
async function loadPictureFiles(result) {
  for (const page of result.pages || []) for (const element of page.elements || []) if (element.type === 'image' && element.imageFile) element.buffer = (await fs.readFile(element.imageFile).catch(() => null))?.toString('base64') || null;
  return result;
}

/** The elements of one page of a worker answer -> drafts, in order. */
async function draftsOf(page, { register, newImages, pageNumber }) {
  const drafts = [];
  let list = null;
  for (const element of page.elements || []) {
    const common = { ...(element.bbox ? { bbox: element.bbox } : {}), ...(element.readingOrder ? { readingOrder: element.readingOrder } : {}), ...(typeof element.confidence === 'number' ? { confidence: element.confidence } : {}) };
    if (element.type === 'list_item') {
      if (!list) { list = { type: 'list', listItems: [], text: '', ...common }; drafts.push(list); }
      list.listItems.push(oneLine(element.text, 600));
      list.text = list.listItems.map((value) => `• ${value}`).join('\n');
      if (element.bbox && list.bbox) list.bbox = [Math.min(list.bbox[0], element.bbox[0]), Math.min(list.bbox[1], element.bbox[1]), Math.max(list.bbox[2], element.bbox[2]), Math.max(list.bbox[3], element.bbox[3])];
      continue;
    }
    list = null;
    if (['heading', 'paragraph', 'caption', 'note', 'quote'].includes(element.type) && element.text) {
      drafts.push(withLinks({ type: element.type, ...(element.type === 'heading' ? { level: element.level || 2 } : {}), text: clean(element.text), ...common }, element.links));
    } else if (element.type === 'equation' && element.text) drafts.push({ type: 'equation', text: clean(element.text, 1500), formula: element.formula || element.text, ...common });
    else if (element.type === 'metadata' && element.text) drafts.push({ type: 'metadata', kind: element.kind || 'header', text: oneLine(element.text), ...common });
    else if (element.type === 'table' && element.rows?.length) drafts.push({ type: 'table', rows: element.rows.map((row) => row.map((cell) => oneLine(cell, 500))), ...(element.cells?.length ? { cells: element.cells } : {}), headerRow: element.headerRow !== false, text: element.rows.map((row) => row.join(' | ')).join('\n'), ...(element.caption ? { caption: oneLine(element.caption, 300) } : {}), ...common });
    else if (element.type === 'chart') drafts.push({ type: 'chart', chartKind: element.chartKind, title: oneLine(element.title, 200), rows: element.rows || [], headerRow: true, text: [element.title && `Chart: ${element.title}`, ...(element.rows || []).map((row) => row.join(' | '))].filter(Boolean).join('\n'), ...common });
    else if (element.type === 'link') { const url = safeLink(element.url); if (url) drafts.push({ type: 'link', url, text: oneLine(element.text, 300) || url, linkSource: 'hyperlink', ...common }); }
    else if (element.type === 'image' && (element.imageFile || element.buffer)) {
      const bytes = element.buffer ? Buffer.from(element.buffer, 'base64') : await fs.readFile(element.imageFile).catch(() => null);
      const loaded = bytes && (await pictureFrom(new Map([['picture', bytes]]), 'picture'));
      if (!loaded || Math.min(loaded.width, loaded.height) < MIN_IMAGE_SIDE) continue;
      const record = register(loaded, pageNumber, newImages);
      if (!record) continue;
      drafts.push(withLinks({ type: 'image', imageId: record.id, width: loaded.width, height: loaded.height, ...(element.alt ? { alt: oneLine(element.alt, 300) } : {}), ...(element.caption ? { caption: oneLine(element.caption, 400) } : {}), ...(element.renderedCrop ? { flags: ['cut-from-page'] } : {}), ...(record.pages.length > 1 ? { repeatedOn: record.pages.length } : {}), ...common }, element.links));
    } else if (element.type === 'text' && element.paragraphs?.length) {
      const paragraphs = element.paragraphs.filter((p) => p.text);
      const title = TITLE_PLACEHOLDERS.test(element.placeholder || '');
      if (/^(footer|date|slide_number|header)$/.test(element.placeholder || '')) { drafts.push({ type: 'metadata', kind: element.placeholder.replace('_', ' '), text: oneLine(paragraphs.map((p) => p.text).join(' ')), ...common }); continue; }
      const format = { size: Math.max(0, ...paragraphs.map((p) => p.size || 0)) || undefined, bold: paragraphs.some((p) => p.bold) || undefined };
      const links = [...paragraphs.flatMap((p) => p.links || []), ...(element.links || [])];
      if (title || element.placeholder === 'subtitle') drafts.push(withLinks({ type: 'heading', level: title ? 1 : 2, text: oneLine(paragraphs.map((p) => p.text).join(' ')), format, ...common }, links));
      else if (paragraphs.length >= 2 && (paragraphs.some((p) => p.level > 0) || /^(body|object)$/.test(element.placeholder || ''))) drafts.push(withLinks({ type: 'list', listItems: paragraphs.map((p) => oneLine(p.text, 600)), levels: paragraphs.map((p) => p.level || 0), text: paragraphs.map((p) => `${'  '.repeat(p.level || 0)}• ${oneLine(p.text, 600)}`).join('\n'), format, ...common }, links));
      else for (const paragraph of paragraphs) drafts.push(withLinks({ type: 'paragraph', text: clean(paragraph.text), format: { size: paragraph.size || undefined, bold: paragraph.bold || undefined }, ...common }, paragraph.links));
    }
  }
  return drafts;
}

/** One link item for every distinct address found on a page (links of elements, addresses typed in the text). */
function withLinkItems(drafts) {
  const out = drafts.filter((draft) => draft.type !== 'link');
  const seen = new Set();
  const add = (url, text, bbox, source) => { if (!url || seen.has(url)) return; seen.add(url); out.push({ type: 'link', url, text: text || url, ...(bbox ? { bbox } : {}), linkSource: source }); };
  for (const draft of drafts) if (draft.type === 'link') add(draft.url, draft.text, draft.bbox, draft.linkSource);
  for (const draft of drafts) for (const link of draft.links || []) add(link.url, link.text, draft.bbox, 'hyperlink');
  for (const draft of drafts) if (draft.type !== 'link' && draft.type !== 'metadata') for (const found of findUrls(draft.text)) add(safeLink(found.url), found.text, draft.bbox, 'text');
  return out;
}

/** Emits the pages of a worker answer through ctx.onPage (previews: the given function, else a drawing of the page's content). */
async function emitPages(result, { ctx, engine, method, previewOf }) {
  const warnings = [...(result.warnings || [])];
  const register = makePictureRegistry(warnings);
  const pages = result.pages || [];
  let done = 0;
  for (const page of pages) {
    if (ctx.signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    const newImages = [];
    const drafts = withLinkItems(await draftsOf(page, { register, newImages, pageNumber: page.number }));
    const items = buildItems(page.number, drafts, { engine, method });
    const preview = (previewOf && await previewOf(page.number, items)) || await drawItems(items).catch(() => null);
    const title = items.find((item) => item.type === 'heading')?.text || oneLine(items.find((item) => item.text && item.type !== 'metadata')?.text || '', 80);
    const chars = items.reduce((sum, item) => sum + (item.text || '').replace(/\s/g, '').length, 0);
    done += 1;
    ctx.progress('text', done, pages.length);
    await ctx.onPage({ number: page.number, kind: page.kind || 'page', title, width: Math.round(page.width) || 0, height: Math.round(page.height) || 0, preview, items, newImages, scanned: false, needsVision: false, vectorOps: 0, chars, hasImages: items.some((item) => item.type === 'image') });
  }
  return { metadata: { ...(result.metadata || {}), pageCount: pages.length }, pageCount: pages.length, warnings };
}

async function viaWorker(command, extension, { buffer, ctx, timeoutMs = 300000, engine, method, previewOf }) {
  const space = await workspace(buffer, extension);
  try {
    const result = await loadPictureFiles(await runner.call(command, { path: space.file, outdir: space.outdir }, { timeoutMs, signal: ctx.signal }));
    return await emitPages(result, { ctx, engine, method, previewOf });
  } finally { await space.cleanup(); }
}

const pythonPptx = {
  name: 'python-pptx', formats: ['pptx'],
  available: () => runner.has('python-pptx'),
  run: ({ buffer, ctx, previewOf }) => viaWorker('pptx', 'pptx', { buffer, ctx, engine: 'python-pptx', method: 'shape-tree', previewOf })
};

const pythonHtml = {
  name: 'beautifulsoup', formats: ['html'],
  available: () => runner.has('bs4'),
  run: ({ buffer, ctx }) => viaWorker('html', 'html', { buffer, ctx, timeoutMs: 120000, engine: 'beautifulsoup', method: 'dom' })
};

const pymupdf = {
  name: 'pymupdf', formats: ['pdf'],
  available: async () => process.env.VEAVE_ALLOW_AGPL === '1' && runner.has('pymupdf'),
  run: ({ buffer, ctx }) => viaWorker('pymupdf', 'pdf', { buffer, ctx, engine: 'pymupdf', method: 'text-layer' })
};

/** Docling on an Office file it can read: its elements are the document. */
const doclingOffice = {
  name: 'docling', formats: ['docx', 'xlsx', 'pptx'],
  available: () => runner.has('docling'),
  run: ({ buffer, ctx, format }) => viaWorker('docling', format, { buffer, ctx, timeoutMs: DOCLING_TIMEOUT_MS, engine: 'docling', method: 'layout-analysis' })
};

/** Docling's analysis of a PDF as a worker answer (cut-out figures read into memory). */
async function doclingPdf(buffer, ctx) {
  const space = await workspace(buffer, 'pdf');
  try { return await loadPictureFiles(await runner.call('docling', { path: space.file, outdir: space.outdir }, { timeoutMs: DOCLING_TIMEOUT_MS, signal: ctx.signal })); } finally { await space.cleanup(); }
}

module.exports = { pythonPptx, pythonHtml, pymupdf, doclingOffice, doclingPdf, emitPages, draftsOf, withLinkItems, workspace };
