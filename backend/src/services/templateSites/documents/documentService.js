/**
 * Documents of a site (PDF, Word, Excel, PowerPoint, pictures, HTML files, direct document addresses, and websites): upload or fetch,
 * background reading by the extraction engines (see engines/index.js) with progress, retry, fallback and cancellation, the reviewed structure
 * with where every element came from, the stored pictures, and handing the content the owner selected to the page-writing job.
 * The file and everything cut out of it are stored as blobs (S3 when it is configured, GridFS otherwise); a picture only enters the site's media
 * library when the owner selects it and adds it to the website.
 */
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const sharp = require('sharp');
const TemplateDocument = require('../../../models/TemplateDocument');
const TemplateAsset = require('../../../models/TemplateAsset');
const logger = require('../../../utils/logger');
const { ValidationError, NotFoundError, ConflictError } = require('../../../utils/errors');
const store = require('./documentStore');
const common = require('./common');
const understanding = require('./understanding');
const sourceBlock = require('./sourceBlock');
const integration = require('./integration');
const postProcess = require('./postProcess');
const engines = require('./engines');
const { fetchPublic, assertPublicUrl, FetchError } = require('./engines/webFetch');
const { clampOptions } = require('./engines/webAdapter');

const active = new Map(); // documentId -> AbortController (readings running in THIS process)
const STALE_MS = 6 * 60 * 1000;
const MAX_MS = Number.parseInt(process.env.DOCUMENT_MAX_MS, 10) || 45 * 60 * 1000;
const TERMINAL = ['ready', 'failed', 'cancelled'];
const TRANSIENT = new Set(['ENGINE_TIMEOUT', 'ENGINE_UNAVAILABLE', 'TIMEOUT', 'FETCH_FAILED']);
const MIME = {
  pdf: 'application/pdf', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', html: 'text/html', web: 'text/html'
};
const FORMAT_LABEL = { pdf: 'PDF', pptx: 'PowerPoint', ppt: 'PowerPoint', docx: 'Word', doc: 'Word', xlsx: 'Excel', xls: 'Excel', image: 'Picture', html: 'HTML', web: 'Website' };
const UNIT = { pdf: 'pages', pptx: 'slides', ppt: 'slides', xlsx: 'sheets', xls: 'sheets', web: 'pages' };

const siteService = () => require('../templateSiteService');

/** A person-readable failure for a reading error. */
function failureOf(error) {
  const known = {
    DOCUMENT_ENCRYPTED: 'The document is password protected. Remove the password and add it again.',
    DOCUMENT_UNREADABLE: 'The document could not be read. It may be damaged.', DOCUMENT_EMPTY: 'The document has no pages, slides or content.',
    DOCUMENT_TOO_LARGE: 'The document is too large to read.', LEGACY_UNSUPPORTED: error?.message, NO_ENGINE: error?.message, READ_TIMEOUT: 'Reading took too long and was stopped. Try a smaller document or fewer pages.',
    BLOCKED_ADDRESS: 'That address cannot be used: it points to a private or reserved network.', INVALID_URL: error?.message, UNRESOLVED: 'That address could not be found.', HTTP_ERROR: error?.message, TOO_LARGE: error?.message, TIMEOUT: 'The site took too long to answer.', UNSUPPORTED_CONTENT: error?.message
  };
  const code = known[error?.code] ? error.code : 'READ_FAILED';
  return { code, message: known[error?.code] || `The document could not be read: ${String(error?.message || 'unknown error').slice(0, 200)}` };
}

/** The kind of document the bytes are (decided from the bytes; the name only settles old Office files), or a ValidationError a person can act on. */
function kindOf(buffer, name = '') {
  const sniffed = common.sniffFormat(buffer);
  if (sniffed === 'pdf') return 'pdf';
  if (sniffed === 'zip') {
    if (buffer.includes(Buffer.from('ppt/presentation.xml'))) return 'pptx';
    if (buffer.includes(Buffer.from('word/document.xml'))) return 'docx';
    if (buffer.includes(Buffer.from('xl/workbook.xml'))) return 'xlsx';
  }
  if (sniffed === 'ppt') {
    const text = (value) => buffer.includes(Buffer.from(value, 'utf16le'));
    if (text('PowerPoint Document')) return 'ppt';
    if (text('WordDocument')) return 'doc';
    if (text('Workbook') || text('Book')) return 'xls';
    const ext = /\.(ppt|doc|xls)$/i.exec(name)?.[1]?.toLowerCase();
    if (ext) return ext;
  }
  const picture = require('../../ai/remoteImageLocalizer').sniffImage?.(buffer);
  if (picture) return 'image';
  const head = buffer.subarray(0, 4096).toString('utf8').toLowerCase();
  if (/<!doctype html|<html[\s>]/.test(head) || (/\.html?$/i.test(name) && /<(head|body|div|p|h1|table)[\s>]/.test(head))) return 'html';
  throw new ValidationError('Add a PDF, a Word, Excel or PowerPoint file, a picture of a document, or an HTML file.');
}

const present = (doc, { full = false } = {}) => {
  const pages = doc.pages || [];
  const base = {
    id: String(doc._id), siteId: String(doc.siteId), name: doc.name, format: doc.format, formatLabel: FORMAT_LABEL[doc.format] || doc.format, unit: UNIT[doc.format] || (doc.format === 'docx' || doc.format === 'doc' ? 'pages' : 'pages'),
    size: doc.size, status: doc.status, stage: doc.stage, progress: doc.progress,
    pageCount: doc.pageCount, pagesDone: doc.pagesDone, error: doc.error || null, errorCode: doc.errorCode || null, attempts: doc.attempts, warnings: doc.warnings || [],
    metadata: doc.metadata || {}, overview: doc.overview || null, itemCount: pages.reduce((sum, page) => sum + (page.items || []).length, 0), imageCount: (doc.images || []).length,
    source: doc.source ? { type: doc.source.type, url: doc.source.url || null, finalUrl: doc.source.finalUrl || null, options: doc.source.options || null } : { type: 'upload' },
    parentId: doc.parentId ? String(doc.parentId) : null, children: (doc.children || []).map((child) => ({ id: String(child.id), name: child.name, url: child.url, format: child.format })),
    extraction: doc.extraction || null,
    done: TERMINAL.includes(doc.status), createdAt: doc.createdAt, updatedAt: doc.updatedAt
  };
  if (!full) return base;
  return {
    ...base,
    log: (doc.log || []).slice(-120),
    pages: pages.map((page) => ({ number: page.number, kind: page.kind, title: page.title, url: page.url || null, width: page.width, height: page.height, scanned: Boolean(page.scanned), ocr: page.ocr || null, hasPreview: Boolean(page.previewId), warnings: page.warnings || [], pageMeta: page.pageMeta || null, items: page.items || [] })),
    images: (doc.images || []).map((image) => ({ id: image.id, width: image.width, height: image.height, mime: image.mime, bytes: image.bytes, pages: image.pages, sourceUrl: image.sourceUrl || null, sha1: image.hash || null }))
  };
};

async function ownedDocument(user, siteId, docId) {
  const site = await siteService().getSite(user, siteId);
  if (!mongoose.isValidObjectId(docId)) throw new NotFoundError('Document');
  const doc = await TemplateDocument.findOne({ _id: docId, siteId: site._id, deletedAt: null });
  if (!doc) throw new NotFoundError('Document');
  // A reading that stopped (the server restarted) is shown as failed, so it can be retried instead of looking busy forever.
  if (!TERMINAL.includes(doc.status) && !active.has(String(doc._id)) && Date.now() - new Date(doc.updatedAt).getTime() > STALE_MS) {
    doc.status = 'failed'; doc.errorCode = 'INTERRUPTED'; doc.error = 'The reading was interrupted. Retry it.'; doc.stage = 'Interrupted';
    await doc.save();
  }
  return { site, doc };
}

/** Stores a file the site has not got yet and starts reading it; the same bytes in the same site are one document. */
async function ingest({ user, siteId, buffer, name, source = { type: 'upload' }, parentId = null, deps = {} }) {
  const site = await siteService().getSite(user, siteId);
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new ValidationError('Choose a file to add.');
  if (buffer.length > common.MAX_BYTES) throw new ValidationError(`The document is larger than ${Math.round(common.MAX_BYTES / 1048576)} MB.`);
  const cleanName = String(name || 'document').replace(/[\\/]/g, '').trim().slice(0, 160) || 'document';
  const format = kindOf(buffer, cleanName);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const existing = await TemplateDocument.findOne({ siteId: site._id, sha256, deletedAt: null }).sort({ createdAt: -1 });
  if (existing && existing.status !== 'failed' && existing.status !== 'cancelled') return { document: present(existing), reused: true };
  if (existing) { await retryRecord(existing, deps); return { document: present(await TemplateDocument.findById(existing._id)), reused: true }; }
  const fileId = await store.save(buffer, cleanName, { siteId: String(site._id), kind: 'original' });
  const doc = await TemplateDocument.create({ siteId: site._id, userId: siteService().idOf(user), name: cleanName, format, mime: MIME[format] || 'application/octet-stream', size: buffer.length, sha256, fileId, source, parentId, status: 'queued', stage: 'Waiting to start', progress: 1 });
  schedule(doc._id, deps);
  return { document: present(doc), reused: false };
}

async function create({ user, siteId, buffer, originalName = 'document', deps = {} }) {
  return ingest({ user, siteId, buffer, name: originalName, source: { type: 'upload' }, deps });
}

/** A web address: a page or a whole site (read in a browser), or a link straight to a document. Checked at once, fetched in the background. */
async function createFromUrl({ user, siteId, url, options = {}, deps = {} }) {
  const site = await siteService().getSite(user, siteId);
  let parsed;
  try { parsed = await assertPublicUrl(String(url || '').trim(), { allowHosts: deps.allowHosts || [] }); } catch (error) {
    throw new ValidationError(error instanceof FetchError ? error.message : 'That is not a valid web address.');
  }
  const crawlOptions = clampOptions(options);
  const key = crypto.createHash('sha256').update(JSON.stringify([parsed.href, crawlOptions])).digest('hex');
  const existing = await TemplateDocument.findOne({ siteId: site._id, sha256: key, deletedAt: null }).sort({ createdAt: -1 });
  if (existing && existing.status !== 'failed' && existing.status !== 'cancelled') return { document: present(existing), reused: true };
  if (existing) { await retryRecord(existing, deps); return { document: present(await TemplateDocument.findById(existing._id)), reused: true }; }
  const doc = await TemplateDocument.create({ siteId: site._id, userId: siteService().idOf(user), name: parsed.hostname + (parsed.pathname.length > 1 ? parsed.pathname : ''), format: 'web', mime: 'text/html', size: 0, sha256: key, fileId: '', source: { type: 'url', url: parsed.href, options: crawlOptions }, status: 'queued', stage: 'Waiting to start', progress: 1 });
  schedule(doc._id, deps);
  return { document: present(doc), reused: false };
}

function schedule(docId, deps = {}) {
  setImmediate(() => { read(docId, deps).catch((error) => logger.error(`Document ${docId} failed unexpectedly: ${error.message}`)); });
}

async function dropDerived(doc) {
  const ids = [...(doc.pages || []).flatMap((page) => [page.previewId]), ...(doc.images || []).map((image) => image.fileId)].filter(Boolean);
  await Promise.all(ids.map((id) => store.remove(id)));
}

async function retryRecord(doc, deps) {
  await dropDerived(doc);
  await TemplateDocument.updateOne({ _id: doc._id }, { $set: { status: 'queued', stage: 'Waiting to start', progress: 1, error: null, errorCode: null, cancelRequested: false, pages: [], images: [], warnings: [], overview: null, pagesDone: 0, children: [], extraction: null, log: [] }, $inc: { attempts: 1 } });
  schedule(doc._id, deps);
}

async function retry(user, siteId, docId, { deps = {} } = {}) {
  const { doc } = await ownedDocument(user, siteId, docId);
  if (!['failed', 'cancelled'].includes(doc.status)) throw new ConflictError('Only a document that failed or was cancelled can be read again.');
  await retryRecord(doc, deps);
  return present(await TemplateDocument.findById(doc._id));
}

async function cancel(user, siteId, docId) {
  const { doc } = await ownedDocument(user, siteId, docId);
  if (TERMINAL.includes(doc.status)) return present(doc);
  await TemplateDocument.updateOne({ _id: doc._id }, { $set: { cancelRequested: true } });
  const controller = active.get(String(doc._id));
  if (controller) controller.abort(); else await TemplateDocument.updateOne({ _id: doc._id }, { $set: { status: 'cancelled', stage: 'Cancelled' } });
  return present(await TemplateDocument.findById(doc._id));
}

async function remove(user, siteId, docId) {
  const { doc } = await ownedDocument(user, siteId, docId);
  const controller = active.get(String(doc._id));
  if (controller) controller.abort();
  await dropDerived(doc);
  if (doc.fileId) await store.remove(doc.fileId);
  await TemplateDocument.deleteOne({ _id: doc._id });
  return { removed: true };
}

async function list(user, siteId) {
  const site = await siteService().getSite(user, siteId);
  const docs = await TemplateDocument.find({ siteId: site._id, deletedAt: null }).select('-pages -images -log').sort({ createdAt: -1 }).limit(100).lean();
  return docs.map((doc) => present({ ...doc, pages: [], images: [] }));
}

async function get(user, siteId, docId, { full = true } = {}) {
  const { doc } = await ownedDocument(user, siteId, docId);
  return present(doc, { full: full && doc.status === 'ready' });
}

/** The extraction engines that are installed (for the status page). */
const engineStatus = () => engines.status();

/** Bytes of one thing of a document: 'original', 'page-<n>' (the page picture) or 'img-<n>' (an extracted picture). */
async function assetOf(user, siteId, docId, key) {
  const { doc } = await ownedDocument(user, siteId, docId);
  let fileId = null; let mime = 'application/octet-stream'; let name = doc.name;
  if (key === 'original') { fileId = doc.fileId; mime = doc.mime; } else if (/^page-\d+$/.test(key)) {
    const page = (doc.pages || []).find((entry) => entry.number === Number(key.slice(5)));
    fileId = page?.previewId; mime = page?.previewMime || 'image/jpeg'; name = `page-${key.slice(5)}.jpg`;
  } else if (/^thumb-\d+$/.test(key)) {
    const page = (doc.pages || []).find((entry) => entry.number === Number(key.slice(6)));
    fileId = page?.previewId; name = `thumb-${key.slice(6)}.jpg`;
    if (!fileId) throw new NotFoundError('File');
    const bytes = await sharp(await store.read(fileId)).resize({ width: 220, withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer();
    return { buffer: bytes, mime: 'image/jpeg', name };
  } else if (/^img-\d+$/.test(key)) {
    const image = (doc.images || []).find((entry) => entry.id === key);
    fileId = image?.fileId; mime = image?.mime || 'image/png'; name = `${key}.${mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1]}`;
  }
  if (!fileId) throw new NotFoundError('File');
  return { buffer: await store.read(fileId), mime, name };
}

const PROGRESS = { fetching: [2, 5], reading: [5, 8], 'extracting-text': [8, 28], 'extracting-images': [28, 52], layout: [52, 62] };

/** Reads one document in the background: fetching (addresses), reading by the engines, tables and charts, text in pictures, understanding. */
async function read(docId, deps = {}) {
  const doc = await TemplateDocument.findById(docId);
  if (!doc || doc.status !== 'queued') return;
  const id = String(doc._id);
  const controller = new AbortController();
  active.set(id, controller);
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('Reading took too long.'), { code: 'READ_TIMEOUT' })), MAX_MS);
  const started = Date.now();
  let created = [];
  let state = { pages: [], images: [], warnings: [] };
  const update = (fields) => TemplateDocument.updateOne({ _id: doc._id }, { $set: fields }).catch(() => {});
  const log = (entry) => { const row = { at: new Date().toISOString(), level: entry.level || 'info', engine: entry.engine || '', message: String(entry.message || '').slice(0, 400), ...(entry.page ? { page: entry.page } : {}) }; TemplateDocument.updateOne({ _id: doc._id }, { $push: { log: { $each: [row], $slice: -300 } } }).catch(() => {}); };
  let lastWrite = 0;
  const report = (status, stage, progress, extra = {}) => {
    const now = Date.now();
    if (now - lastWrite < 250 && status === doc.status && !extra.force) return undefined;
    lastWrite = now;
    doc.status = status;
    return update({ status, stage, progress: Math.max(1, Math.min(99, Math.round(progress))), ...(extra.fields || {}) });
  };
  const checkCancelled = async () => {
    if (signal.aborted) throw signal.reason?.code === 'READ_TIMEOUT' ? signal.reason : Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    const flag = await TemplateDocument.exists({ _id: doc._id, cancelRequested: true });
    if (flag) { controller.abort(); throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' }); }
  };
  const saveFile = async (buffer, label, meta) => { const fileId = await store.save(buffer, label, { documentId: id, ...meta }); created.push(fileId); return fileId; };
  const ctx = {
    signal, log, engine: '',
    readFile: (fileId) => store.read(fileId),
    readImage: (imageId) => store.read(state.images.find((image) => image.id === imageId).fileId),
    saveImage: async ({ buffer, mime, width, height, page }) => {
      const record = { id: `img-${state.images.length + 1}`, fileId: '', mime, width, height, bytes: buffer.length, pages: [page] };
      state.images.push(record); // the id is taken before any waiting, so parallel cuts never share one
      record.fileId = await saveFile(buffer, `${record.id}.png`, { kind: 'image' });
      return record;
    },
    // When an engine fails half way, what it had emitted is thrown away before the next engine starts.
    reset: async () => { await Promise.all(created.map((fileId) => store.remove(fileId))); created = []; state = { pages: [], images: [], warnings: [] }; ctx.state = state; await update({ pagesDone: 0 }); },
    progress: (stage, done, total) => {
      const span = PROGRESS[stage] || PROGRESS['extracting-images'];
      const at = span[0] + ((span[1] - span[0]) * done) / Math.max(1, total);
      if (stage === 'reading') return report('reading', 'Reading pages and slides', span[0]);
      if (stage === 'text') return report('extracting-text', `Extracting text (${done}/${total})`, at);
      if (stage === 'layout') return report('processing-tables', `Analysing layout, tables and formulas (${done}/${total})`, at);
      return report('extracting-images', `Extracting images, tables and charts (${done}/${total})`, at);
    },
    onPage: async (page) => {
      await checkCancelled();
      let previewId = '';
      if (page.preview) previewId = await saveFile(page.preview.buffer, `page-${page.number}.jpg`, { kind: 'preview', page: page.number });
      for (const image of page.newImages || []) {
        const fileId = await saveFile(image.buffer, `${image.id}.${image.mime === 'image/jpeg' ? 'jpg' : image.mime.split('/')[1] || 'png'}`, { kind: 'image', page: page.number });
        state.images.push({ id: image.id, fileId, mime: image.mime, width: image.width, height: image.height, bytes: image.bytes, pages: image.pages || [page.number], hash: image.hash });
      }
      for (const item of page.items) if (item.imageId) {
        const record = state.images.find((image) => image.id === item.imageId);
        if (record && !record.pages.includes(page.number)) record.pages.push(page.number);
        if (record && item.sourceUrl && !record.sourceUrl) record.sourceUrl = item.sourceUrl;
      }
      const visionFileId = page.scanned && page.visionImageId ? state.images.find((image) => image.id === page.visionImageId)?.fileId || '' : '';
      for (const item of page.items) { item.engine = item.engine || ctx.engine; }
      state.pages.push({ number: page.number, kind: page.kind, title: page.title, url: page.url || '', pageMeta: page.pageMeta || null, width: page.width, height: page.height, previewId, previewMime: page.preview?.mime || '', visionFileId, scanned: Boolean(page.scanned), needsVision: Boolean(page.needsVision), items: page.items, warnings: [] });
      await update({ pagesDone: state.pages.length });
    }
  };
  ctx.state = state;

  try {
    await report('reading', 'Preparing', 2, { force: true });
    let format = doc.format;
    let buffer = null;
    let url = null;
    // An address: fetched here (checked at every redirect). A document is read as that document; a page is crawled.
    if (doc.source?.type === 'url' && !doc.fileId) {
      await report('fetching', 'Fetching the address', 3, { force: true });
      const got = await fetchPublic(doc.source.url, { allowHosts: deps.allowHosts || [], signal });
      await update({ 'source.finalUrl': got.url, 'source.contentType': got.contentType });
      log({ message: `Fetched ${got.url} (${got.contentType || 'unknown type'}, ${got.buffer.length} bytes).` });
      let kind = null;
      try { kind = kindOf(got.buffer, new URL(got.url).pathname); } catch { kind = null; }
      if (kind && kind !== 'html') {
        format = kind; buffer = got.buffer;
        const name = decodeURIComponent(new URL(got.url).pathname.split('/').pop() || doc.name).slice(0, 160) || doc.name;
        const fileId = await store.save(buffer, name, { siteId: String(doc.siteId), kind: 'original' });
        doc.fileId = fileId;
        await update({ format, mime: MIME[format] || got.contentType, size: buffer.length, fileId, name });
      } else if (kind === 'html' || /html/.test(got.contentType)) { format = 'web'; url = got.url; } else throw Object.assign(new Error('That address is not a web page or a supported document.'), { code: 'UNSUPPORTED_CONTENT' });
    } else if (format === 'web') url = doc.source.url;
    else buffer = await store.read(doc.fileId);

    let extracted;
    for (let attempt = 1; ; attempt += 1) {
      try {
        extracted = await engines.extract({ format, buffer, url, options: doc.source?.options, ctx, deps });
        break;
      } catch (error) {
        if (attempt >= 2 || !TRANSIENT.has(error?.code) || signal.aborted) throw error;
        log({ level: 'warn', message: `Reading failed (${String(error.message).slice(0, 120)}). Trying once more.` });
        await ctx.reset();
      }
    }
    await checkCancelled();
    state = ctx.state;
    state.warnings.push(...(extracted.warnings || []));
    await update({ pageCount: extracted.pageCount, metadata: extracted.metadata || {} });
    if (extracted.originalHtml && !doc.fileId) {
      const fileId = await saveFile(Buffer.from(extracted.originalHtml, 'utf8'), 'page.html', { kind: 'original' });
      doc.fileId = fileId;
      await update({ fileId, size: Buffer.byteLength(extracted.originalHtml) });
    }

    // Charts, diagrams and illustrations drawn on a page, and pages with no text layer, are understood from the page picture.
    await report('processing-tables', 'Processing tables and charts', 62, { force: true });
    await understanding.understandPages(state.pages, ctx, { signal, deps, warn: (text) => state.warnings.push(text), progress: (done, total) => report('processing-tables', `Understanding pages with charts, diagrams and scans (${done}/${total})`, 62 + (8 * done) / Math.max(1, total)) });
    await checkCancelled();
    await report('understanding', 'Recognising text in pictures', 70, { force: true });
    await understanding.recognizeText(state.pages, ctx, { signal, deps, warn: (text) => state.warnings.push(text), progress: (done, total) => report('understanding', `Recognising text in pictures (${done}/${total})`, 70 + (10 * done) / Math.max(1, total)) });
    await checkCancelled();
    await report('understanding', 'Understanding the document', 80, { force: true });
    await understanding.describePictures(state.pages, ctx, { signal, deps, progress: (done, total) => report('understanding', `Describing pictures (${done}/${total})`, 80 + (12 * done) / Math.max(1, total)) });
    await checkCancelled();
    const overview = await understanding.overview(state.pages, extracted.metadata, { deps });

    // Linked documents of a website are documents of their own, read in turn.
    const children = [];
    for (const linked of extracted.linkedDocuments || []) {
      try {
        const child = await ingest({ user: { _id: doc.userId }, siteId: doc.siteId, buffer: linked.buffer, name: linked.name, source: { type: 'url', url: linked.url, finalUrl: linked.url, parent: id }, parentId: doc._id, deps });
        children.push({ id: child.document.id, name: child.document.name, url: linked.url, format: child.document.format });
        for (const page of state.pages) for (const item of page.items) if (item.type === 'link' && item.url === linked.url) item.documentId = child.document.id;
      } catch (error) { state.warnings.push(`The linked document ${linked.name} could not be added: ${String(error.message).slice(0, 100)}`); }
    }

    postProcess.finalize(state.pages, { documentId: id, documentName: doc.name, engine: extracted.engine });
    const pagesOut = state.pages.map(({ needsVision, ...page }) => page);
    await TemplateDocument.updateOne({ _id: doc._id }, { $set: { status: 'ready', stage: 'Ready to review', progress: 100, pages: pagesOut, images: state.images, warnings: state.warnings.slice(0, 25), overview, pageCount: extracted.pageCount, pagesDone: state.pages.length, children, extraction: { engine: extracted.engine, attempts: extracted.attempts || [], ms: Date.now() - started } } });
  } catch (error) {
    const cause = signal.aborted && signal.reason?.code === 'READ_TIMEOUT' ? signal.reason : error;
    await Promise.all(created.map((fileId) => store.remove(fileId)));
    if (cause?.code === 'CANCELLED') await TemplateDocument.updateOne({ _id: doc._id }, { $set: { status: 'cancelled', stage: 'Cancelled', pages: [], images: [] } });
    else {
      const failure = failureOf(cause);
      logger.warn(`Reading document ${id} failed: ${cause.message}`);
      log({ level: 'error', message: String(cause.message).slice(0, 300) });
      await TemplateDocument.updateOne({ _id: doc._id }, { $set: { status: 'failed', stage: 'Failed', error: failure.message, errorCode: failure.code, pages: [], images: [] } });
    }
  } finally { clearTimeout(timer); active.delete(id); }
}

async function fitForLibrary(buffer, limit) {
  if (buffer.length <= limit) return buffer;
  let quality = 90; let side = 4096;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const out = await sharp(buffer).rotate().resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true }).jpeg({ quality }).toBuffer();
    if (out.length <= limit) return out;
    quality = Math.max(60, quality - 8); side = Math.round(side * 0.8);
  }
  throw new ValidationError('A selected picture is too large to add to the site.');
}

/**
 * Puts the owner's selection to work: the selected pictures go into the site's media library (the same storage as any upload), and the
 * page-writing job starts with the selected content attached. Nothing that was not selected is passed on.
 */
async function integrate({ user, siteId, docId, pageId, itemIds, note = '', sectionNumber = null, sectionName = '', sectionMode = '', mode = 'auto', split = true, idempotencyKey = null, deps = {} }) {
  const { site, doc } = await ownedDocument(user, siteId, docId);
  if (doc.status !== 'ready') throw new ConflictError('The document is still being read.');
  const wanted = new Set((Array.isArray(itemIds) ? itemIds : []).map(String));
  if (!wanted.size) throw new ValidationError('Select at least one item to add to the website.');
  let entries = [];
  for (const page of doc.pages) for (const item of page.items) if (wanted.has(item.id)) entries.push({ page, item });
  if (entries.length !== wanted.size) throw new ValidationError('Some selected items are not in this document any more. Reload the document and select again.');
  const preview = await sourceBlock.build({ documentId: doc._id, itemIds: [...wanted], assets: {} }, { max: Infinity });
  if (preview.length > sourceBlock.MAX_CHARS) throw new ValidationError(`The selection is too long (${preview.length.toLocaleString()} characters; the limit is ${sourceBlock.MAX_CHARS.toLocaleString()}). Select less.`);
  // A picture chosen twice (the same file on two slides) is used once.
  const deduped = integration.dedupeEntries(entries);
  entries = deduped.entries;
  // The owner's own words decide whether the page is rewritten from the content or the content is added to it.
  const decision = ['append', 'replace'].includes(mode) ? { mode, source: 'owner', reason: '' } : await require('./mode').decideMode({ note, deps });
  const section = sectionMode === 'new' ? { mode: 'new' } : Number(sectionNumber) > 0 && String(sectionName || '').trim() ? { number: Number(sectionNumber), name: String(sectionName).trim().slice(0, 120) } : null;

  // The pictures go into the site's media library once, whatever the number of parts.
  const uploads = require('../templateUploadService');
  const jobs = require('../templateJobManager');
  const assets = {};
  const imageIds = [...new Set(entries.filter(({ item }) => item.imageId).map(({ item }) => item.imageId))];
  for (const imageId of imageIds) {
    const record = doc.images.find((image) => image.id === imageId);
    if (!record) continue;
    const first = entries.find(({ item }) => item.imageId === imageId);
    const bytes = await fitForLibrary(await store.read(record.fileId), uploads.MAX_BYTES);
    const stored = await uploads.addUpload({ user, siteId, buffer: bytes, originalName: `${doc.name.replace(/\.[^.]+$/, '')} - ${first.page.kind} ${record.pages?.[0] || first.page.number}`.slice(0, 110), pageId });
    const alt = oneLine(first.item.alt || first.item.caption || first.item.description || '');
    const caption = oneLine(first.item.caption || first.item.description || '');
    await TemplateAsset.updateOne({ _id: stored.photo.id, $or: [{ alt: '' }, { alt: null }] }, { $set: { alt: alt.slice(0, 200), ...(caption ? { caption: caption.slice(0, 400) } : {}) } }).catch(() => {});
    assets[imageId] = { path: stored.photo.path, alt: alt.slice(0, 200), note: `From the document "${doc.name}"${caption ? `: ${caption}` : ''}`.slice(0, 300) };
  }

  // A picture the page already shows is not added a second time: the writer is told, and updates the section that shows it.
  try {
    const target = await require('../../../models/TemplatePage').findById(pageId).lean();
    const { files } = await siteService().loadSiteFiles(site);
    const code = files.filter((file) => typeof file.content === 'string' && (file.path === target?.componentPath || /^src\/data\//.test(file.path))).map((file) => file.content).join('\n');
    for (const info of Object.values(assets)) if (info.path && code.includes(info.path)) info.onPage = true;
  } catch { /* the check is a help; without it the writer is still told to use each picture once */ }
  // Pictures with their names (equipment, people, places): one card each, the first designed by the AI and the rest added one after another.
  const cardPlan = split === false || section?.mode === 'new' ? null : require('./cards').buildCards(entries, Object.fromEntries((doc.images || []).map((image) => [image.id, { width: image.width, height: image.height }])));
  if (cardPlan) {
    const withPath = cardPlan.cards.filter((card) => assets[card.imageId]).map((card) => ({ ...card, path: assets[card.imageId].path }));
    if (withPath.length >= 3) {
      const [first, ...rest] = withPath;
      const unit = entries[0].page.kind === 'slide' ? 'slides' : entries[0].page.kind === 'sheet' ? 'sheets' : 'pages';
      const pagesUsed = [...new Set(entries.map(({ page }) => page.number))];
      const firstIds = [...cardPlan.intro.map(({ item }) => item.id), ...first.itemIds];
      const steps = [
        { label: first.title, itemIds: firstIds, instruction: integration.cardsInstruction({ docName: doc.name, unit, intro: cardPlan.intro, first, cardCount: withPath.length, note, section, mode: decision.mode, pages: pagesUsed }), attachments: [{ path: first.path, placement: 'section', note: assets[first.imageId].note }] },
        ...rest.map((card, index) => ({ label: card.title, itemIds: card.itemIds, instruction: integration.oneCardInstruction({ docName: doc.name, card, index: index + 1, total: withPath.length, section }), attachments: [{ path: card.path, placement: 'section', note: assets[card.imageId].note }] }))
      ];
      const queue = { id: `dq_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, kind: 'cards', index: 0, total: steps.length, steps, cards: rest.map((card) => ({ path: card.path, title: card.title, text: card.text, alt: card.alt, width: card.width, height: card.height })), anchor: { path: first.path, title: first.title, text: first.text, alt: first.alt }, focusSection: section?.name || '' };
      const job = await jobs.startRegenerate({ user, siteId, pageId, instruction: steps[0].instruction, attachments: steps[0].attachments, focusSection: section?.name || '', idempotencyKey, sourceDocument: { documentId: String(doc._id), documentName: doc.name, itemIds: firstIds, assets, pages: pagesUsed, queue } });
      return { job, stored: Object.keys(assets).length, itemCount: entries.length, droppedDuplicates: deduped.dropped, mode: decision.mode, modeSource: decision.source, cards: withPath.length, parts: steps.map((step) => step.label) };
    }
  }

  // Related pieces stay together; a large selection becomes a short queue of parts, run one after another.
  const groups = split === false ? [{ index: 0, label: 'Selected content', itemIds: entries.map(({ item }) => item.id), pages: [...new Set(entries.map(({ page }) => page.number))], entries }] : integration.groupSelection(entries);
  const unit = entries[0].page.kind === 'slide' ? 'slides' : entries[0].page.kind === 'sheet' ? 'sheets' : 'pages';
  const steps = groups.map((group) => ({
    label: group.label, itemIds: group.itemIds,
    instruction: integration.stepInstruction({ docName: doc.name, unit, group, groups, note, section, mode: decision.mode, already: group.entries.filter(({ item }) => item.imageId && assets[item.imageId]?.onPage).length }),
    attachments: [...new Set(group.entries.filter(({ item }) => item.imageId && assets[item.imageId]).map(({ item }) => item.imageId))].slice(0, uploads.MAX_ATTACHMENTS).map((imageId) => ({ path: assets[imageId].path, placement: 'section', note: assets[imageId].note }))
  }));
  const queue = steps.length > 1 ? { id: `dq_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, index: 0, total: steps.length, steps: steps.map(({ label, itemIds: ids, instruction, attachments }) => ({ label, itemIds: ids, instruction, attachments })), focusSection: section?.name || '' } : null;
  const job = await jobs.startRegenerate({
    user, siteId, pageId, instruction: steps[0].instruction, attachments: steps[0].attachments, focusSection: section?.name || '', idempotencyKey,
    sourceDocument: { documentId: String(doc._id), documentName: doc.name, itemIds: steps[0].itemIds, assets, pages: groups[0].pages, ...(queue ? { queue } : {}) }
  });
  return { job, stored: Object.keys(assets).length, itemCount: entries.length, droppedDuplicates: deduped.dropped, mode: decision.mode, modeSource: decision.source, parts: steps.map((step) => step.label) };
}

const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

/**
 * A document added on the Create page: stored and read by the same engines as a site's document, but owned by a document-to-website
 * project (workflowId) and limited to what that workflow supports. The same bytes in the same project are one document.
 */
const WORKFLOW_FORMATS = ['pdf', 'pptx'];
async function ingestForWorkflow({ userId, workflowId, buffer, name, deps = {} }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new ValidationError('The file is empty.');
  if (buffer.length > common.MAX_BYTES) throw new ValidationError(`The document is larger than ${Math.round(common.MAX_BYTES / 1048576)} MB.`);
  const cleanName = String(name || 'document').replace(/[\\/]/g, '').trim().slice(0, 160) || 'document';
  let format;
  try { format = kindOf(buffer, cleanName); } catch { throw new ValidationError('This file is not a readable PDF or PowerPoint (.pptx) file.'); }
  if (!WORKFLOW_FORMATS.includes(format)) throw new ValidationError(format === 'ppt' ? 'Old .ppt files are not supported here. Save the presentation as .pptx and add it again.' : 'Only PDF and PowerPoint (.pptx) documents can be used to build a website.');
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const existing = await TemplateDocument.findOne({ workflowId, sha256, deletedAt: null }).sort({ createdAt: -1 });
  if (existing && existing.status !== 'failed' && existing.status !== 'cancelled') return { doc: existing, reused: true };
  if (existing) { await retryRecord(existing, deps); return { doc: await TemplateDocument.findById(existing._id), reused: true }; }
  const fileId = await store.save(buffer, cleanName, { workflowId: String(workflowId), kind: 'original' });
  const doc = await TemplateDocument.create({ workflowId, userId, name: cleanName, format, mime: MIME[format], size: buffer.length, sha256, fileId, source: { type: 'upload' }, status: 'queued', stage: 'Waiting to start', progress: 1 });
  schedule(doc._id, deps);
  return { doc, reused: false };
}

/** Marks a reading that stopped (the server restarted) as failed so it can be retried instead of looking busy forever. */
async function settleStale(doc) {
  if (!TERMINAL.includes(doc.status) && !active.has(String(doc._id)) && Date.now() - new Date(doc.updatedAt).getTime() > STALE_MS) {
    doc.status = 'failed'; doc.errorCode = 'INTERRUPTED'; doc.error = 'The reading was interrupted. Retry it.'; doc.stage = 'Interrupted';
    await doc.save();
  }
  return doc;
}

async function retryDocument(doc, deps = {}) {
  if (!['failed', 'cancelled'].includes(doc.status)) throw new ConflictError('Only a document that failed or was cancelled can be read again.');
  await retryRecord(doc, deps);
  return TemplateDocument.findById(doc._id);
}

async function removeDocument(doc) {
  const controller = active.get(String(doc._id));
  if (controller) controller.abort();
  await dropDerived(doc);
  if (doc.fileId) await store.remove(doc.fileId);
  await TemplateDocument.deleteOne({ _id: doc._id });
}

async function cancelDocument(doc) {
  if (TERMINAL.includes(doc.status)) return;
  await TemplateDocument.updateOne({ _id: doc._id }, { $set: { cancelRequested: true } });
  const controller = active.get(String(doc._id));
  if (controller) controller.abort(); else await TemplateDocument.updateOne({ _id: doc._id }, { $set: { status: 'cancelled', stage: 'Cancelled' } });
}

/** Bytes of an extracted picture of a document. */
async function imageBytes(doc, imageId) {
  const image = (doc.images || []).find((entry) => entry.id === imageId);
  if (!image?.fileId) return null;
  return { buffer: await store.read(image.fileId), record: image };
}

module.exports = { create, createFromUrl, ingest, list, get, retry, cancel, remove, assetOf, integrate, present, read, kindOf, schedule, active, engineStatus, TERMINAL, ingestForWorkflow, settleStale, retryDocument, removeDocument, cancelDocument, imageBytes, failureOf, FORMAT_LABEL };
