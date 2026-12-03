/**
 * Steps applied to every document after its engines have read it, whatever engine it was: the reading order, where every item came from
 * (document, page or slide, type, position, engine, method, confidence) and tables that continue on the next page.
 */
const CONTENT = (item) => !['metadata', 'link', 'note'].includes(item.type);

/** A table cut by a page break is one table: the continuation is linked to the first part, and the first part carries the whole table. */
function joinSpanningTables(pages) {
  for (let i = 0; i + 1 < pages.length; i += 1) {
    const here = pages[i].items.filter(CONTENT);
    const next = pages[i + 1].items.filter(CONTENT);
    const tail = here[here.length - 1];
    const head = next[0];
    if (!tail || !head || tail.type !== 'table' || head.type !== 'table' || head.continuesFrom) continue;
    if (pages[i].kind !== 'page' || pages[i + 1].kind !== 'page') continue;
    const columns = (table) => Math.max(0, ...(table.rows || []).map((row) => row.length));
    if (!columns(tail) || columns(tail) !== columns(head)) continue;
    // It must end at the foot of one page and start at the top of the next (when positions are known).
    if (tail.bbox && tail.bbox[3] < 0.6) continue;
    if (head.bbox && head.bbox[1] > 0.4) continue;
    const first = tail.continuesFrom ? pages.flatMap((page) => page.items).find((item) => item.id === tail.continuesFrom) : tail;
    if (!first) continue;
    const repeated = JSON.stringify(head.rows[0]) === JSON.stringify(first.rows[0]);
    first.mergedRows = [...(first.mergedRows || first.rows), ...(repeated ? head.rows.slice(1) : head.rows)];
    first.spansPages = [...new Set([...(first.spansPages || [pages[i].number]), pages[i + 1].number])];
    first.continuesOn = head.id;
    tail.continuesOn = head.id;
    head.continuesFrom = first.id;
    head.repeatsHeader = repeated;
  }
}

function finalize(pages, { documentId, documentName, engine }) {
  for (const page of pages) {
    page.items.forEach((item, index) => {
      item.readingOrder = index + 1;
      item.engine = item.engine || engine;
      item.method = item.method || 'text-layer';
      const box = Array.isArray(item.bbox) && item.bbox.length === 4 ? item.bbox.map((value) => Math.round(value * 10000) / 10000) : null;
      if (box) item.bbox = box;
      item.provenance = {
        documentId: String(documentId), document: documentName, [page.kind === 'slide' ? 'slide' : page.kind === 'sheet' ? 'sheet' : 'page']: page.number, type: item.type,
        position: box ? { unit: 'fraction', bbox: box, ...(page.width && page.height ? { points: [Math.round(box[0] * page.width), Math.round(box[1] * page.height), Math.round(box[2] * page.width), Math.round(box[3] * page.height)] } : {}) } : null,
        readingOrder: index + 1, engine: item.engine, method: item.method, confidence: typeof item.confidence === 'number' ? item.confidence : null,
        ...(page.url ? { url: page.url } : {}), ...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {})
      };
    });
  }
  joinSpanningTables(pages);
}

module.exports = { finalize, joinSpanningTables };
