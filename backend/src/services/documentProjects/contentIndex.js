/**
 * The extracted content of a PDF-to-website project, as the planner and the website writer see it.
 *
 * The documents are read by the existing extraction engines (services/templateSites/documents) and stored as TemplateDocument records. This module
 * only reads those records: it gives every item and picture an id that is unique across the project's documents ("d1.p3-5", "d1.img-2"),
 * decides which items matter for coverage, flags pictures that cannot be used well, and writes the compact text digest sent to the AI.
 */
const TemplateDocument = require('../../models/TemplateDocument');

const MIN_SIDE = Number.parseInt(process.env.DOCPROJECT_MIN_IMAGE_SIDE, 10) || 90;
const MAX_ASPECT = 7;
const COVERED_TYPES = new Set(['heading', 'paragraph', 'list', 'table', 'stat', 'quote', 'note', 'chart', 'diagram', 'link', 'equation']);
const oneLine = (value, max = 400) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const itemId = (doc, id) => `d${doc}.${id}`;
const imageKey = (doc, id) => `d${doc}.${id}`;

/** Splits "d2.p3-5" into { doc: 2, local: 'p3-5' }. */
function parseId(id) {
  const match = /^d(\d+)\.(.+)$/.exec(String(id || ''));
  return match ? { doc: Number(match[1]), local: match[2] } : null;
}

function textOf(item) {
  if (item.listItems?.length) return item.listItems.join('; ');
  if (item.rows?.length) return item.rows.map((row) => row.join(' | ')).join(' / ');
  if (item.type === 'stat') return `${item.value ?? ''} ${item.label ?? ''} ${item.text ?? ''}`;
  if (item.type === 'link') return `${item.text || ''} ${item.url || ''}`;
  return item.text || item.formula || '';
}

/** What a picture is (judged only from numbers): unusable pictures are reported in the plan instead of being placed. */
function judgeImage(record) {
  const { width = 0, height = 0 } = record;
  if (!width || !height) return 'its size is unknown';
  if (Math.min(width, height) < MIN_SIDE) return `it is too small (${width}x${height})`;
  const aspect = Math.max(width / height, height / width);
  if (aspect > MAX_ASPECT) return `it is a thin strip (${width}x${height}), probably decoration`;
  return null;
}

/**
 * Loads the ready documents of a project and builds the index.
 * @returns {{ documents, items: Map, images: Map, order: string[], pages: object[], stats }}
 */
async function build(workflowId) {
  const docs = await TemplateDocument.find({ workflowId, deletedAt: null }).sort({ createdAt: 1, _id: 1 }).lean();
  return fromDocuments(docs);
}

function fromDocuments(docs) {
  const documents = [];
  const items = new Map();
  const images = new Map();
  const order = [];
  const pages = [];
  const seenHash = new Map();
  let scannedPages = 0; let ocrPages = 0; const unreadablePages = [];

  docs.forEach((doc, index) => {
    const n = index + 1;
    documents.push({ index: n, id: String(doc._id), name: doc.name, format: doc.format, status: doc.status, pageCount: doc.pageCount || (doc.pages || []).length, title: doc.metadata?.title || '', overview: doc.overview || null });
    const byImage = new Map();
    for (const image of doc.images || []) {
      const key = imageKey(n, image.id);
      const unsuitable = judgeImage(image);
      const duplicateOf = image.hash && seenHash.has(image.hash) ? seenHash.get(image.hash) : null;
      if (image.hash && !seenHash.has(image.hash)) seenHash.set(image.hash, key);
      const record = { id: key, doc: n, local: image.id, width: image.width, height: image.height, mime: image.mime, bytes: image.bytes, pages: image.pages || [], hash: image.hash || null, unsuitable, duplicateOf, caption: '', alt: '', description: '', under: '', figureKind: '', text: '' };
      images.set(key, record);
      byImage.set(image.id, record);
    }
    for (const page of doc.pages || []) {
      if (page.scanned) scannedPages += 1;
      if (page.ocr) ocrPages += 1;
      const pageItems = page.items || [];
      if (!pageItems.length) unreadablePages.push({ doc: n, page: page.number, reason: page.scanned ? 'a scanned page where no text could be recognised' : 'no readable content' });
      const headings = new Map(pageItems.filter((item) => item.type === 'heading').map((item) => [item.id, item.text]));
      const entry = { doc: n, number: page.number, title: page.title || '', scanned: Boolean(page.scanned), itemIds: [] };
      for (const item of pageItems) {
        const id = itemId(n, item.id);
        const under = item.under ? itemId(n, item.under) : null;
        if (item.type === 'image' && item.imageId && byImage.has(item.imageId)) {
          const record = byImage.get(item.imageId);
          if (!record.caption) {
            record.caption = oneLine(item.caption, 300); record.alt = oneLine(item.alt, 200); record.description = oneLine(item.description, 400);
            record.figureKind = item.figureKind || ''; record.under = under && headings.get(item.under) ? oneLine(headings.get(item.under), 120) : ''; record.text = oneLine(item.ocrText, 300);
            record.page = page.number;
          }
        }
        const text = oneLine(textOf(item), 20000);
        items.set(id, { id, doc: n, page: page.number, local: item.id, type: item.type, level: item.level || null, text, under, imageId: item.imageId ? imageKey(n, item.imageId) : null, flags: item.flags || [], confidence: item.confidence ?? null, method: item.method || null, rows: item.rows || null, listItems: item.listItems || null, url: item.url || null, covered: COVERED_TYPES.has(item.type) && Boolean(text) && !(item.flags || []).includes('repeated') && item.type !== 'metadata' });
        order.push(id);
        entry.itemIds.push(id);
      }
      pages.push(entry);
    }
  });

  const coverable = [...items.values()].filter((item) => item.covered);
  const stats = {
    documents: documents.length,
    pages: pages.length,
    items: items.size,
    coverableItems: coverable.length,
    characters: coverable.reduce((sum, item) => sum + item.text.length, 0),
    tables: coverable.filter((item) => item.type === 'table').length,
    images: images.size,
    usableImages: [...images.values()].filter((image) => !image.unsuitable && !image.duplicateOf).length,
    scannedPages, ocrPages, unreadablePages
  };
  return { documents, items, images, order, pages, stats };
}

const aspectOf = (image) => (image.width > image.height * 1.08 ? 'landscape' : image.height > image.width * 1.08 ? 'portrait' : 'square');

/**
 * The text the AI reads: every page with its items (id, type, text) and every picture (id, page, size, caption, where it sits).
 * When the document is large, the text of each item is shortened evenly so the whole document still fits; ids are never dropped.
 */
function digest(index, { budget = Number.parseInt(process.env.DOCPROJECT_DIGEST_CHARS, 10) || 110000 } = {}) {
  const coverable = [...index.items.values()].filter((item) => item.covered);
  const fixed = coverable.length * 28;
  let per = 1200;
  const total = coverable.reduce((sum, item) => sum + Math.min(item.text.length, per), 0) + fixed;
  if (total > budget) {
    const room = Math.max(1, budget - fixed);
    per = Math.max(70, Math.floor((room / Math.max(1, coverable.reduce((sum, item) => sum + Math.min(item.text.length, 1200), 0))) * 1200));
  }
  const lines = [];
  for (const document of index.documents) lines.push(`DOCUMENT d${document.index}: "${document.name}"${document.title ? ` (title: ${document.title})` : ''}, ${document.format === 'pptx' ? `PowerPoint presentation, ${document.pageCount} slide(s); each "PAGE" below is one slide` : `${document.pageCount} page(s)`}${document.overview?.summary ? `\n  overview: ${oneLine(document.overview.summary, 400)}` : ''}`);
  for (const page of index.pages) {
    const body = page.itemIds.map((id) => index.items.get(id)).filter((item) => item && item.covered).map((item) => {
      const clipped = item.text.length > per ? `${item.text.slice(0, per)}…` : item.text;
      const note = item.flags.includes('needs-review') ? ' UNVERIFIED' : item.method === 'ocr' ? ' (OCR)' : '';
      return `  ${item.id} [${item.type}${item.level ? ` h${item.level}` : ''}]${note} ${clipped}`;
    });
    lines.push(`\nPAGE d${page.doc} p${page.number}${page.title ? ` "${oneLine(page.title, 100)}"` : ''}${page.scanned ? ' (scanned)' : ''}:${body.length ? `\n${body.join('\n')}` : ' (no readable content)'}`);
  }
  const imageLines = [...index.images.values()].map((image) => `  ${image.id} page ${image.pages.join('/') || '?'} ${image.width}x${image.height} ${aspectOf(image)}${image.unsuitable ? ` UNSUITABLE: ${image.unsuitable}` : ''}${image.duplicateOf ? ` DUPLICATE of ${image.duplicateOf}` : ''}${image.under ? ` under "${image.under}"` : ''}${image.caption ? ` caption "${image.caption}"` : ''}${image.description ? ` looks like: ${image.description}` : image.alt ? ` looks like: ${image.alt}` : ''}`);
  lines.push(`\nIMAGES FOUND IN THE DOCUMENTS (${index.images.size}):${imageLines.length ? `\n${imageLines.join('\n')}` : ' none'}`);
  return lines.join('\n');
}

module.exports = { build, fromDocuments, digest, parseId, judgeImage, aspectOf, itemId, imageKey, COVERED_TYPES, oneLine, textOf };
