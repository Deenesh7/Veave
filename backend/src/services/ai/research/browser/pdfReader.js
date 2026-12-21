/**
 * Official documents for the research: a PDF (prospectus, annual report, fee structure, accreditation certificate ...) read as TEXT ONLY.
 *
 * The bytes are fetched over the same public-network rule as every page (each redirect hop is checked), with a size limit and a timeout.
 * The text layer is read with pdfjs (the same library and the same line and table logic as the document import, without rendering pages
 * or pictures), and returned in the shape of a page record, so a fact quoted from a PDF is verified against its text like any page.
 * A scanned PDF without a text layer yields no text: it is reported as such, never guessed.
 */
const { buildLines, findTables } = require('../../../templateSites/documents/pdfExtractor');

const PDF_URL = /\.pdf(?:[?#]|$)/i;
const isPdfUrl = (url) => { try { return PDF_URL.test(new URL(url).pathname); } catch { return PDF_URL.test(String(url || '')); } };
const isPdfBytes = (buffer) => buffer && buffer.length > 4 && buffer.subarray(0, 5).toString('latin1') === '%PDF-';
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

let pdfjsPromise = null;
const loadPdfjs = () => { pdfjsPromise = pdfjsPromise || import('pdfjs-dist/legacy/build/pdf.mjs'); return pdfjsPromise; };

/**
 * @param buffer   the PDF's bytes
 * @param options  { maxPages, maxText, signal }
 * @returns {{ title, author, pageCount, pagesRead, text, headings, tables, emails, scanned }}
 */
async function readPdfText(buffer, { maxPages = 40, maxText = 60000, signal = null } = {}) {
  const pdfjs = await loadPdfjs();
  let pdf;
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, verbosity: 0 });
  try { pdf = await task.promise; } catch (error) {
    await task.destroy().catch(() => {});
    throw new Error(error?.name === 'PasswordException' ? 'the PDF is password protected' : 'the PDF could not be read (it may be damaged)');
  }
  try {
    const info = await pdf.getMetadata().then((meta) => meta?.info || {}).catch(() => ({}));
    const total = Math.min(pdf.numPages, maxPages);
    const parts = [];
    const tables = [];
    const headings = [];
    let length = 0;
    let chars = 0;
    for (let n = 1; n <= total && length < maxText; n += 1) {
      signal?.throwIfAborted?.();
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const runs = content.items.filter((item) => item.str && item.str.trim()).map((item) => ({ str: item.str, x: item.transform[4], y: item.transform[5], w: item.width || 0, size: Math.hypot(item.transform[2], item.transform[3]) || item.height || 10, font: item.fontName }));
      page.cleanup();
      if (!runs.length) continue;
      const lines = buildLines(runs);
      const body = [...runs].sort((a, b) => a.size - b.size)[Math.floor(runs.length / 2)].size;
      for (const line of lines) if (line.size >= body * 1.3 && line.text.length >= 3 && line.text.length <= 120 && headings.length < 60) headings.push({ level: line.size >= body * 1.8 ? 1 : 2, text: line.text.trim() });
      for (const table of findTables(lines)) if (tables.length < 12 && table.rows.length >= 2) tables.push({ caption: `page ${n}`, header: table.rows[0], rows: table.rows.slice(1, 41) });
      const text = lines.map((line) => line.text.trim()).filter(Boolean).join('\n');
      chars += text.replace(/\s/g, '').length;
      parts.push(text);
      length += text.length;
    }
    const text = parts.join('\n\n').slice(0, maxText);
    return {
      title: String(info.Title || '').replace(/\s+/g, ' ').trim().slice(0, 240), author: String(info.Author || '').slice(0, 160),
      pageCount: pdf.numPages, pagesRead: total, text, headings, tables, emails: [...new Set(text.match(EMAIL) || [])].slice(0, 10),
      scanned: chars < 25 * Math.max(1, total)
    };
  } finally { await task.destroy().catch(() => {}); }
}

module.exports = { readPdfText, isPdfUrl, isPdfBytes };
