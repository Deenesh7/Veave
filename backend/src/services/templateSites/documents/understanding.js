/**
 * Document understanding with the AI the site already uses (OpenRouter, the same vision model that captions uploaded photos):
 *  - describes each extracted picture (alt text and a description, kept apart from anything the document itself says),
 *  - reads scanned pages and image-only slides (OCR and layout) from the page picture,
 *  - finds charts, diagrams and illustrations drawn as vector graphics and cuts them out as pictures,
 *  - writes a short overview of the document.
 * Every call is optional: without a vision model the document is still read, and what could not be understood is said so.
 */
const sharp = require('sharp');
const { makeItem, oneLine, clean } = require('./common');
const ocr = require('./engines/ocr');

function provider() {
  try { return require('../../llm').getProvider(); } catch { return null; }
}
const visionEnabled = (deps = {}) => Boolean(deps.vision || deps.describe) || (process.env.DOCUMENT_VISION !== 'off' && Boolean(provider()));

async function callVision({ system, user, image, maxTokens = 4000 }, deps = {}) {
  if (deps.vision) return deps.vision({ system, user, image });
  const llm = provider();
  if (!llm) throw new Error('No vision model is configured.');
  const { data } = await llm.generateStructured({ system, user, image, temperature: 0.1, maxTokens });
  return data;
}

async function pool(list, size, task, signal) {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, list.length) }, async () => {
    while (next < list.length && !signal?.aborted) { const at = next; next += 1; await task(list[at], at); }
  });
  await Promise.all(workers);
}

const TYPES = new Set(['heading', 'paragraph', 'list', 'table', 'stat', 'caption', 'chart', 'diagram', 'note', 'quote']);

const SCAN_SYSTEM = [
  'You read ONE page or slide of a document from its picture, for a website builder. Answer with JSON only:',
  '{"items":[{"type":"heading|paragraph|list|table|stat|caption|chart|diagram|note","level":number (headings: 1 is the largest),"text":string,"listItems":string[] (lists),"rows":string[][] (tables and chart data),"confidence":number 0..1}],',
  '"figures":[{"kind":"chart|diagram|illustration|photo","title":string,"description":string,"bbox":[x0,y0,x1,y1]}]}',
  'Rules: transcribe the text EXACTLY as printed, in reading order, keeping names, designations, numbers, dates and spelling. Never invent, complete or correct content.',
  'Where text is hard to read write [unclear] in its place and lower the confidence. A table is rows of cells. A chart is its title and the values you can actually read.',
  'bbox values are fractions (0 to 1) of the picture width and height, top-left origin. List only real figures (charts, diagrams, illustrations, photographs), not decoration.'
].join('\n');

const FIGURE_SYSTEM = [
  'You look at ONE page or slide of a document and find the charts, diagrams and illustrations drawn on it (not photographs of people or places that are normal pictures, and not tables). Answer with JSON only:',
  '{"figures":[{"kind":"chart|diagram|illustration","title":string,"description":string,"bbox":[x0,y0,x1,y1]}]}',
  'bbox values are fractions (0 to 1) of the picture width and height, top-left origin, covering the whole figure with its title and legend. description says what the figure shows, using only what is visible.',
  'Return {"figures":[]} when the page has none. Never invent anything.'
].join('\n');

const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : null; };
const validBox = (box) => Array.isArray(box) && box.length === 4 && box.every((value) => num(value) !== null) && box[2] > box[0] + 0.03 && box[3] > box[1] + 0.03;

async function cropFigure(previewBuffer, box) {
  const meta = await sharp(previewBuffer).metadata();
  const left = Math.max(0, Math.floor(box[0] * meta.width)); const top = Math.max(0, Math.floor(box[1] * meta.height));
  const width = Math.min(meta.width - left, Math.ceil((box[2] - box[0]) * meta.width)); const height = Math.min(meta.height - top, Math.ceil((box[3] - box[1]) * meta.height));
  if (width < 60 || height < 60) return null;
  return { buffer: await sharp(previewBuffer).extract({ left, top, width, height }).png().toBuffer(), width, height };
}

/**
 * Finds charts and diagrams on pages that have vector drawings, and (for pages with no text layer) reads the page from its picture.
 * `ctx` gives the document's storage: readFile(fileId), saveImage({ buffer, mime, width, height, page }) -> { id }.
 */
async function understandPages(pages, ctx, { signal, deps = {}, progress = () => {}, warn = () => {} } = {}) {
  if (!visionEnabled(deps)) {
    const scanned = pages.filter((page) => page.scanned && !page.ocr);
    if (scanned.length) warn(`${scanned.length} scanned page${scanned.length === 1 ? '' : 's'} could not be read as text because no AI vision model is configured. The page picture can still be added to the website.`);
    return;
  }
  const targets = pages.filter((page) => page.needsVision && !(page.scanned && page.ocr) && (page.visionFileId || page.previewId));
  let done = 0;
  await pool(targets, 3, async (page) => {
    try {
      const fileId = page.visionFileId || page.previewId;
      const source = await ctx.readFile(fileId);
      const jpeg = await sharp(source).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
      const image = { base64: jpeg.toString('base64'), mimeType: 'image/jpeg' };
      const answer = await callVision(page.scanned
        ? { system: SCAN_SYSTEM, user: `Read this ${page.kind}.`, image, maxTokens: 6000 }
        : { system: FIGURE_SYSTEM, user: `Find the figures on this ${page.kind}. Text already read from it, for context: ${oneLine(page.items.map((item) => item.text).filter(Boolean).join(' '), 1200)}`, image, maxTokens: 1500 }, deps);
      if (!answer || typeof answer !== 'object') throw new Error('The vision model gave no usable answer.');
      let seq = Math.max(0, ...page.items.map((item) => Number(String(item.id).split('-')[1]) || 0));
      if (page.scanned && Array.isArray(answer.items)) {
        let heading = null;
        for (const raw of answer.items.slice(0, 120)) {
          const type = TYPES.has(raw?.type) ? raw.type : 'paragraph';
          const text = clean(raw?.text || '', 6000);
          const rows = Array.isArray(raw?.rows) ? raw.rows.slice(0, 80).map((row) => (Array.isArray(row) ? row.slice(0, 20).map((cell) => oneLine(cell, 400)) : [])) : null;
          const listItems = Array.isArray(raw?.listItems) ? raw.listItems.slice(0, 80).map((value) => oneLine(value, 600)).filter(Boolean) : null;
          if (!text && !(rows && rows.length) && !(listItems && listItems.length)) continue;
          seq += 1;
          const confidence = num(raw?.confidence);
          const unclear = /\[unclear\]/i.test(text) || (confidence !== null && confidence < 0.6);
          const item = makeItem(page.number, seq, {
            type, text: text || (rows ? rows.map((r) => r.join(' | ')).join('\n') : listItems.map((v) => `• ${v}`).join('\n')),
            ...(type === 'heading' ? { level: Math.min(4, Math.max(1, Math.round(num(raw?.level) || 2))) } : {}), ...(rows?.length ? { rows, headerRow: true } : {}), ...(listItems?.length ? { listItems } : {}),
            ...(heading && type !== 'heading' ? { under: heading.id } : {}), flags: ['read-from-picture', ...(unclear ? ['needs-review'] : [])], ...(unclear ? { reviewNote: 'Parts of this text were hard to read from the page picture. Check it against the original page.' } : {})
          });
          if (type === 'heading') heading = item;
          page.items.push(item);
        }
        const fullPage = page.items.find((item) => item.type === 'image' && item.bbox && (item.bbox[2] - item.bbox[0]) * (item.bbox[3] - item.bbox[1]) > 0.8);
        if (fullPage) { fullPage.flags = [...new Set([...(fullPage.flags || []), 'full-page-scan'])]; }
        if (!answer.items.length) page.warnings = [...(page.warnings || []), 'Nothing readable was found on this page.'];
      }
      for (const figure of (Array.isArray(answer.figures) ? answer.figures : []).slice(0, 8)) {
        if (!validBox(figure?.bbox)) continue;
        // A figure that is just an existing extracted picture is not cut out again.
        const covered = page.items.some((item) => item.type === 'image' && item.bbox && item.bbox[0] <= figure.bbox[0] + 0.05 && item.bbox[1] <= figure.bbox[1] + 0.05 && item.bbox[2] >= figure.bbox[2] - 0.05 && item.bbox[3] >= figure.bbox[3] - 0.05);
        if (covered) continue;
        const cropped = await cropFigure(page.scanned && page.visionFileId ? source : await ctx.readFile(page.previewId), figure.bbox).catch(() => null);
        if (!cropped) continue;
        const kind = ['chart', 'diagram', 'illustration', 'photo'].includes(figure.kind) ? figure.kind : 'illustration';
        const saved = await ctx.saveImage({ buffer: cropped.buffer, mime: 'image/png', width: cropped.width, height: cropped.height, page: page.number });
        seq += 1;
        page.items.push(makeItem(page.number, seq, {
          type: kind === 'chart' ? 'chart' : kind === 'diagram' ? 'diagram' : 'image', imageId: saved.id, width: cropped.width, height: cropped.height, bbox: figure.bbox.map((v) => Math.min(1, Math.max(0, v))),
          title: oneLine(figure.title, 200), alt: oneLine(figure.title || figure.description, 200), description: oneLine(figure.description, 500), figureKind: kind,
          flags: ['cut-from-page', 'ai-described']
        }));
      }
    } catch (error) {
      if (error?.code === 'CANCELLED') throw error;
      page.warnings = [...(page.warnings || []), `This ${page.kind} could not be fully understood: ${String(error.message).slice(0, 160)}`];
    } finally {
      done += 1;
      progress(done, targets.length);
    }
  }, signal);
}

/** Alt text and a description for every picture that has none from the document itself. The document's own alt text and captions are kept as they are. */
async function describePictures(pages, ctx, { signal, deps = {}, progress = () => {} } = {}) {
  const describe = deps.describe || (visionEnabled(deps) && !deps.vision ? require('../templateAssetCaptions').describe : null);
  const unique = new Map();
  for (const page of pages) for (const item of page.items) if (item.imageId && !unique.has(item.imageId)) unique.set(item.imageId, []);
  for (const page of pages) for (const item of page.items) if (item.imageId) unique.get(item.imageId).push(item);
  const ids = [...unique.keys()];
  let done = 0;
  await pool(ids, 3, async (id) => {
    try {
      if (!describe) return;
      const items = unique.get(id);
      const needs = items.some((item) => !item.alt || !item.description);
      if (!needs) return;
      const result = await describe(await ctx.readImage(id));
      for (const item of items) {
        if (!item.alt) item.alt = oneLine(result.alt || result.caption, 200);
        if (!item.description && result.caption) item.description = oneLine(result.caption, 400);
        if (!(item.flags || []).includes('ai-described')) item.flags = [...(item.flags || []), 'ai-described'];
      }
    } catch (error) {
      if (error?.code === 'CANCELLED') throw error;
    } finally { done += 1; progress(done, ids.length); }
  }, signal);
}

/** A short overview of the whole document, from its headings and the start of its text. */
async function overview(pages, metadata, { deps = {} } = {}) {
  if (!visionEnabled(deps)) return null;
  const outline = pages.slice(0, 80).map((page) => `${page.kind} ${page.number}: ${oneLine([page.title, ...page.items.filter((item) => item.type === 'paragraph').slice(0, 1).map((item) => item.text)].filter(Boolean).join(' - '), 220)}`).join('\n').slice(0, 9000);
  try {
    const answer = await callVision({
      system: 'You summarise a document for a website owner. Answer with JSON only: {"summary": string (2 sentences, plain), "topics": string[] (at most 8 short topic names that this document actually covers)}. Use only what is given. Never invent.',
      user: `Document title: ${metadata?.title || '(none)'}\n${outline}`, maxTokens: 500
    }, deps);
    if (!answer || typeof answer !== 'object') return null;
    return { summary: oneLine(answer.summary, 500), topics: (Array.isArray(answer.topics) ? answer.topics : []).map((topic) => oneLine(topic, 60)).filter(Boolean).slice(0, 8) };
  } catch { return null; }
}

/**
 * Text recognition (PaddleOCR) where the text is in a picture:
 *  - a scanned page, or a picture file, is recognised as a whole;
 *  - on pages that have text, pictures large enough to hold text are recognised too (a slide that is a screenshot, a poster in a document).
 * Recognised lines carry their box and confidence; low confidence is flagged for review. Only when no recogniser is installed does the
 * vision model take over (see understandPages).
 */
async function recognizeText(pages, ctx, { signal, deps = {}, progress = () => {}, warn = () => {}, maxPictures = Number.parseInt(process.env.DOCUMENT_OCR_MAX_IMAGES, 10) || 80 } = {}) {
  if (!(await ocr.available(deps))) return;
  const jobs = [];
  for (const page of pages) {
    if (page.scanned && (page.visionFileId || page.previewId)) jobs.push({ page, whole: true });
    else for (const item of page.items) if (item.imageId && !item.repeatedOn && !(item.flags || []).includes('site-chrome') && Math.min(item.width || 0, item.height || 0) >= 160 && Math.max(item.width || 0, item.height || 0) >= 260) jobs.push({ page, item });
  }
  const limited = jobs.filter((job) => job.whole).concat(jobs.filter((job) => !job.whole).slice(0, maxPictures));
  if (jobs.length > limited.length) warn(`Text was recognised in the first ${maxPictures} pictures only.`);
  const cache = new Map();
  let done = 0;
  const nextSeq = (page) => Math.max(0, ...page.items.map((entry) => Number(String(entry.id).split('-')[1]) || 0)) + 1;
  for (const job of limited) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    try {
      const key = job.whole ? `page:${job.page.number}` : job.item.imageId;
      if (!cache.has(key)) {
        const buffer = job.whole ? await ctx.readFile(job.page.visionFileId || job.page.previewId) : await ctx.readImage(job.item.imageId);
        cache.set(key, await ocr.ocrImage(buffer, { deps, signal }));
      }
      const result = cache.get(key);
      const box = job.item?.bbox;
      const map = job.whole || !box ? (b) => b : (b) => [box[0] + b[0] * (box[2] - box[0]), box[1] + b[1] * (box[3] - box[1]), box[0] + b[2] * (box[2] - box[0]), box[1] + b[3] * (box[3] - box[1])];
      const drafts = ocr.linesToDrafts(result.lines, { map, engine: result.engine });
      const text = drafts.map((draft) => draft.text).join(' ');
      const confidence = result.lines.length ? result.lines.reduce((sum, line) => sum + (Number(line.confidence) || 0), 0) / result.lines.length : 0;
      if (job.whole) {
        job.page.ocr = { engine: result.engine, confidence: Math.round(confidence * 1000) / 1000, lines: result.lines.length };
        if (!drafts.length) job.page.warnings = [...(job.page.warnings || []), 'No text was recognised on this page.'];
      } else if (text.replace(/\s/g, '').length < 12 || confidence < 0.55) continue;
      let seq = nextSeq(job.page);
      let heading = null;
      for (const draft of drafts) {
        const item = makeItem(job.page.number, seq, { ...draft, ...(job.item ? { forImage: job.item.id, under: job.item.under } : {}), flags: [...(draft.flags || []), ...(job.item ? ['text-in-picture'] : [])] });
        seq += 1;
        if (!job.item && heading && item.type !== 'heading') item.under = heading.id;
        if (item.type === 'heading') heading = item;
        job.page.items.push(item);
      }
      if (job.item && drafts.length) { job.item.textInPicture = true; job.item.ocrText = oneLine(text, 1500); }
    } catch (error) {
      if (error?.code === 'CANCELLED') throw error;
      job.page.warnings = [...(job.page.warnings || []), `Text recognition failed: ${String(error.message).slice(0, 120)}`];
    } finally { done += 1; progress(done, limited.length); }
  }
}

module.exports = { understandPages, describePictures, overview, visionEnabled, cropFigure, recognizeText };
