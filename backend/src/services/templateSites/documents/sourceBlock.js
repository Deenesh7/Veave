/**
 * The part of the page-writing instruction that carries the document content the owner chose: exactly the selected items, in document
 * order, with where each came from (page or slide, heading) and, for pictures, the file already stored in the site's media library.
 * Written as plain text for the AI agent; it contains no rules about particular sites or subjects.
 */
const TemplateDocument = require('../../../models/TemplateDocument');

const MAX_CHARS = Number.parseInt(process.env.DOCUMENT_INTEGRATION_MAX_CHARS, 10) || 40000;

const RULES = [
  'You are adding material from a source document to this page. Work like a careful editor, not a copier:',
  '1. Read the whole page first (its purpose, its sections, its components and styling). Then decide, for each group of selected material, which EXISTING section it belongs in by what it is about. Only when no existing section fits, add one new section, built from the site\'s own components, spacing and typography.',
  '2. Choose the presentation that suits the content: statistics as a statistics/figures component, tables as a responsive table, people or programmes as cards or lists, charts and diagrams as their picture or as a table of their data, a pictured item with its own text.',
  '3. Use ONLY the facts in the selected material. Keep names, designations, numbers, dates and units exactly as written. Do not invent people, achievements, awards, research, milestones or placeholder entries, and do not fill gaps with guesses. You may tidy wording and headings so it reads professionally, but not change what is claimed.',
  '4. Items marked UNVERIFIED were hard to read or uncertain. Do not present them as confirmed facts: leave them out unless their wording is clearly usable, and never alter their values.',
  '5. Never mix material from different pages or slides into one claim. Keep each picture together with its own caption and the text under the same heading. Do not duplicate content that is already on the page: update or extend the existing section instead.',
  '6. Pictures: use the listed stored file (the path given) exactly as it is, with its alt text. Show the WHOLE picture: give its frame the picture\'s own proportions (the width and height given) and use object-contain on a neutral surface; never crop it with object-cover, never stretch it. Use each picture file once on the page: if the page already shows the file, keep that one and do not add it again. Never replace a listed picture with a stock or generated one, and do not add placeholder images for them.',
  '7. Hyperlinks given with the content (link items, or an address after an arrow) are real: keep the address exactly and use it for the words it belongs to. Never invent an address.',
  '8. Build it like a senior front-end developer: reuse the site\'s components, classes and design tokens; one array of records rendered with .map and a unique stable key per item; no unused variables or imports; responsive; accessible (real alt text, headings in order). Prefer a clear heading plus a short summary over pasting long text, without changing any fact.',
  '9. Leave every unrelated section exactly as it is.'
].join('\n');

const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const table = (rows) => rows.map((row, i) => `    | ${row.map(cell).join(' | ')} |${i === 0 ? `\n    | ${row.map(() => '---').join(' | ')} |` : ''}`).join('\n');

function describeItem(item, headings, assets, imageById) {
  const flagged = (item.flags || []).includes('needs-review');
  const where = item.under && headings.get(item.under) ? ` (under "${headings.get(item.under)}")` : '';
  const origin = item.sourceUrl ? ` [from ${item.sourceUrl}]` : '';
  const sure = typeof item.confidence === 'number' && item.method === 'ocr' ? ` [text recognised from a picture, ${Math.round(item.confidence * 100)}% sure]` : '';
  const head = `- [${item.id} ${item.type}${item.type === 'heading' ? ` level ${item.level || 2}` : ''}]${where}${origin}${sure}${flagged ? ` UNVERIFIED${item.reviewNote ? ` (${item.reviewNote})` : ''}` : ''}`;
  if (item.imageId) {
    const stored = assets?.[item.imageId];
    const record = imageById.get(item.imageId);
    const lines = [`${head} picture${item.figureKind ? ` (${item.figureKind})` : ''}`];
    lines.push(`    file: ${stored?.path || '(not stored)'}${record ? ` (${record.width}x${record.height}, ${record.width > record.height * 1.08 ? 'landscape' : record.height > record.width * 1.08 ? 'portrait' : 'square'})` : ''}`);
    if (stored?.onPage) lines.push('    already on this page: yes (do not add it a second time; update the section that shows it)');
    if (stored?.alt || item.alt) lines.push(`    alt: ${stored?.alt || item.alt}`);
    if (item.caption) lines.push(`    caption in the document: ${item.caption}`);
    if (item.description) lines.push(`    what it shows (written by AI from the picture, not from the document): ${item.description}`);
    if (item.rows?.length) lines.push(`    data:\n${table(item.rows)}`);
    return lines.join('\n');
  }
  if (item.type === 'link') return `${head} ${item.text && item.text !== item.url ? `"${item.text}" -> ` : ''}${item.url}`;
  if (item.type === 'equation') return `${head} ${item.formula || item.text}`;
  if (item.rows?.length) {
    const whole = item.mergedRows || item.rows;
    return `${head}${item.title ? ` "${item.title}"` : ''}${item.chartKind ? ` (${item.chartKind} chart data)` : ''}${item.spansPages ? ` (one table over pages ${item.spansPages.join(', ')}; the rows below are the whole table)` : ''}${item.continuesFrom ? ' (continues the table above)' : ''}\n${table(whole)}`;
  }
  if (item.type === 'stat') return `${head} value "${item.value}" label "${item.label}" (as written: ${item.text})`;
  if (item.listItems?.length) return `${head}\n${item.listItems.map((value, i) => `    ${'  '.repeat(item.levels?.[i] || 0)}- ${value}`).join('\n')}`;
  return `${head} ${String(item.text || '').replace(/\n/g, '\n    ')}`;
}

/** The text block for a job whose `sourceDocument` is { documentId, itemIds, assets }. Returns '' when the document is gone. */
async function build(source, { max = MAX_CHARS } = {}) {
  if (!source?.documentId) return '';
  const doc = await TemplateDocument.findById(source.documentId).lean();
  if (!doc || doc.deletedAt) return '\n\n(The source document was deleted, so its content is not available.)';
  const wanted = new Set(source.itemIds || []);
  const imageById = new Map((doc.images || []).map((image) => [image.id, image]));
  const parts = [];
  for (const page of doc.pages || []) {
    const headings = new Map(page.items.filter((item) => item.type === 'heading').map((item) => [item.id, item.text]));
    const picked = page.items.filter((item) => wanted.has(item.id) && !(item.continuesFrom && wanted.has(item.continuesFrom)));
    if (!picked.length) continue;
    parts.push(`${page.kind === 'slide' ? 'Slide' : 'Page'} ${page.number}${page.title ? ` - "${page.title}"` : ''}:\n${picked.map((item) => describeItem(item, headings, source.assets, imageById)).join('\n')}`);
  }
  if (!parts.length) return '';
  const body = parts.join('\n\n').slice(0, max);
  const title = doc.metadata?.title ? `, titled "${doc.metadata.title}"` : '';
  return `\n\nSOURCE DOCUMENT CONTENT (the owner selected exactly this from the file "${doc.name}"${title}):\n${RULES}\n\n${body}`;
}

module.exports = { build, MAX_CHARS, RULES };
