/**
 * PDF engines.
 *  - pdfjs: Mozilla's PDF.js (Apache-2.0): text layer, pictures at their original resolution, link annotations, page pictures, coordinates.
 *  - docling+pdfjs: Docling reads the layout (reading order, headings, tables with cells, formulas, captions, OCR of scanned pages) and
 *    PDF.js supplies what Docling does not keep: the ORIGINAL embedded pictures, hyperlinks and the page pictures. Each Docling figure
 *    is matched to the embedded picture it covers; a figure with no embedded picture (a chart drawn with lines) is cut from the page.
 * If Docling is missing, fails or times out, the PDF.js reading is used as it is.
 */
const sharp = require('sharp');
const runner = require('./pythonRunner');
const pdfExtractor = require('../pdfExtractor');
const { doclingPdf, draftsOf, withLinkItems } = require('./pythonAdapters');
const { buildItems, iou, overlap } = require('../itemTools');
const { makePictureRegistry } = require('../officeExtractors');
const { oneLine } = require('../common');

const pdfjs = {
  name: 'pdfjs', formats: ['pdf'],
  available: async () => true,
  run: ({ buffer, ctx }) => pdfExtractor.extractPdf(buffer, { signal: ctx.signal, progress: ctx.progress, onPage: ctx.onPage })
};

const bare = ({ id, under, captionId, forImage, selected, ...rest }) => rest; // an item re-used on a rebuilt page gets a new id and section
const center = (box) => (box ? [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2] : null);
const inside = (point, box) => point && box && point[0] >= box[0] && point[0] <= box[2] && point[1] >= box[1] && point[1] <= box[3];

async function cropFromPreview(previewBuffer, box) {
  try {
    const meta = await sharp(previewBuffer).metadata();
    const left = Math.max(0, Math.floor(box[0] * meta.width)); const top = Math.max(0, Math.floor(box[1] * meta.height));
    const width = Math.min(meta.width - left, Math.ceil((box[2] - box[0]) * meta.width)); const height = Math.min(meta.height - top, Math.ceil((box[3] - box[1]) * meta.height));
    if (width < 40 || height < 40) return null;
    return { buffer: await sharp(previewBuffer).extract({ left, top, width, height }).png().toBuffer(), mime: 'image/png', width, height };
  } catch { return null; }
}

/** One page: Docling's structure + PDF.js's pictures, links and previews. */
async function mergePage(pdfPage, dlPage, state) {
  const dlElements = dlPage?.elements || [];
  const dlText = dlElements.filter((element) => element.type !== 'image');
  if (!dlText.length && !dlElements.some((element) => element.type === 'image')) return pdfPage;
  const pdfImages = pdfPage.items.filter((item) => item.type === 'image');
  const pdfLinks = pdfPage.items.filter((item) => item.type === 'link');
  const usedImages = new Set();
  const newImages = [...(pdfPage.newImages || [])];
  const page = { ...dlPage, elements: [] };
  const drafts = [];
  const imageDrafts = [];
  for (const element of dlElements) {
    if (element.type !== 'image') { page.elements.push(element); continue; }
    const match = pdfImages.find((image) => !usedImages.has(image.id) && image.bbox && element.bbox && (iou(image.bbox, element.bbox) > 0.25 || inside(center(image.bbox), element.bbox) || inside(center(element.bbox), image.bbox)));
    if (match) {
      usedImages.add(match.id);
      imageDrafts.push({ ...bare(match), engine: 'pdfjs', method: 'embedded-image', ...(element.caption ? { caption: oneLine(element.caption, 400) } : {}), readingOrder: element.readingOrder, __order: dlElements.indexOf(element) });
    } else if (element.buffer) {
      // A figure with no picture of its own in the file (a chart or diagram drawn with lines): cut from the page, never redrawn.
      const crop = element.bbox && pdfPage.preview ? await cropFromPreview(pdfPage.preview.buffer, element.bbox) : null;
      const bytes = crop || (await sharp(Buffer.from(element.buffer, 'base64')).png().toBuffer().then(async (buf) => { const m = await sharp(buf).metadata(); return { buffer: buf, mime: 'image/png', width: m.width, height: m.height }; }).catch(() => null));
      if (!bytes || Math.min(bytes.width, bytes.height) < 40) continue;
      const id = `img-${state.nextImage()}`;
      newImages.push({ id, buffer: bytes.buffer, mime: bytes.mime, width: bytes.width, height: bytes.height, bytes: bytes.buffer.length, pages: [pdfPage.number], page: pdfPage.number });
      imageDrafts.push({ type: 'image', imageId: id, width: bytes.width, height: bytes.height, bbox: element.bbox, ...(element.caption ? { caption: oneLine(element.caption, 400) } : {}), flags: ['cut-from-page'], engine: 'docling', method: 'figure-crop', __order: dlElements.indexOf(element) });
    }
  }
  const textDrafts = (await draftsOf(page, { register: makePictureRegistry([]), newImages: [], pageNumber: pdfPage.number })).filter((draft) => draft.type !== 'link');
  // Docling's own items in order, with each picture at the place Docling saw it.
  const text = textDrafts.map((draft) => ({ ...draft, engine: 'docling', method: pdfPage.scanned ? 'ocr' : 'layout-analysis' }));
  const merged = [];
  const orderOf = (draft) => dlElements.findIndex((element) => element.bbox === draft.bbox || (element.text && element.text === draft.text));
  let textIndex = 0;
  const pendingImages = imageDrafts.slice().sort((a, b) => a.__order - b.__order);
  for (const draft of text) {
    const at = orderOf(draft);
    while (pendingImages.length && pendingImages[0].__order < (at < 0 ? Infinity : at)) { const { __order, ...image } = pendingImages.shift(); merged.push(image); }
    merged.push(draft);
    textIndex += 1;
  }
  for (const { __order, ...image } of pendingImages) merged.push(image);
  // Pictures only PDF.js found stay too (placed by their position).
  for (const image of pdfImages.filter((entry) => !usedImages.has(entry.id))) {
    const at = merged.findIndex((draft) => draft.bbox && image.bbox && draft.bbox[1] > image.bbox[1] + 0.005);
    merged.splice(at < 0 ? merged.length : at, 0, { ...bare(image), engine: 'pdfjs', method: 'embedded-image' });
  }
  // Hyperlinks: the PDF's own link annotations go on the Docling items they cover.
  for (const draft of merged) {
    if (!draft.bbox || draft.type === 'image' || draft.type === 'metadata') continue;
    const mine = pdfLinks.filter((link) => link.bbox && overlap(draft.bbox, link.bbox) > 0).map((link) => ({ url: link.url, text: link.text }));
    if (mine.length && !draft.links) draft.links = mine;
  }
  const hasDoclingMetadata = merged.some((draft) => draft.type === 'metadata');
  if (!hasDoclingMetadata) for (const item of pdfPage.items.filter((entry) => entry.type === 'metadata')) merged.push(bare(item));
  for (const link of pdfLinks) merged.push({ ...bare(link), engine: 'pdfjs', method: 'link-annotation' });
  const textChars = textDrafts.reduce((sum, draft) => sum + (draft.text || '').replace(/\s/g, '').length, 0);
  const items = buildItems(pdfPage.number, withLinkItems(merged), { engine: 'docling', method: 'layout-analysis' });
  const title = items.find((item) => item.type === 'heading')?.text || pdfPage.title;
  // A scanned page that Docling could read (it runs its own OCR) needs no second recognition pass.
  const scanned = pdfPage.scanned && textChars < 25;
  return { ...pdfPage, items, newImages, title, scanned, needsVision: scanned || (pdfPage.vectorOps > 40 && !imageDrafts.some((draft) => draft.flags?.includes('cut-from-page'))) };
}

const doclingWithPdfjs = {
  name: 'docling+pdfjs', formats: ['pdf'],
  available: () => runner.has('docling'),
  async run({ buffer, ctx }) {
    // PDF.js reads first, in memory, so its pictures and links can be matched to Docling's structure.
    const collected = [];
    const first = await pdfExtractor.extractPdf(buffer, { signal: ctx.signal, progress: ctx.progress, onPage: async (page) => { collected.push(page); } });
    let dl = null;
    const warnings = [...(first.warnings || [])];
    ctx.progress('layout', 0, collected.length);
    try { dl = await doclingPdf(buffer, ctx); warnings.push(...(dl.warnings || [])); } catch (error) {
      if (error?.code === 'CANCELLED') throw error;
      warnings.push(`Docling could not analyse the layout (${String(error.message).slice(0, 140)}); the PDF text layer was used instead.`);
      ctx.log?.({ level: 'warn', engine: 'docling', message: String(error.message).slice(0, 300) });
    }
    const byNumber = new Map((dl?.pages || []).map((page) => [page.number, page]));
    let maxImage = 0;
    for (const page of collected) for (const image of page.newImages || []) maxImage = Math.max(maxImage, Number(String(image.id).replace('img-', '')) || 0);
    const state = { nextImage: () => { maxImage += 1; return maxImage; } };
    let done = 0;
    for (const page of collected) {
      if (ctx.signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
      let result = page;
      try { if (dl) result = await mergePage(page, byNumber.get(page.number), state); } catch (error) { warnings.push(`Page ${page.number}: the layout could not be merged (${String(error.message).slice(0, 100)}).`); result = page; }
      done += 1;
      ctx.progress('layout', done, collected.length);
      await ctx.onPage(result);
    }
    return { ...first, warnings, engine: dl ? 'docling+pdfjs' : 'pdfjs' };
  }
};

module.exports = { pdfjs, doclingWithPdfjs, mergePage };
